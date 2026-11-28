import { describe, expect, it } from 'vitest'
import type { MediaCleanupCaptureStore, MediaCleanupOperationRow, MediaCleanupQueryStore } from '../../src/server/media-cleanup-store'
import type { StorageCapability } from '../../src/server/platform/contracts'
import type { BusinessBackend } from './business-harness'
import { setupCleanupPrepareFixture, expectedPrepareCapture, prepareSnapshot, prepareNow, prepareDigest } from './media-cleanup-prepare-fixture'

type Dependencies = { query: MediaCleanupQueryStore; capture: MediaCleanupCaptureStore; objects: Pick<StorageCapability, 'get'> }
type Factory = (deps: Dependencies) => (operationId: string, now: string) => Promise<MediaCleanupOperationRow>
type Fixture = Awaited<ReturnType<typeof setupCleanupPrepareFixture>>

/** 仅记录实际调用和原驱动异常，不改SQL、结果行或存储状态。 */
function observe(f: Fixture) {
  const calls = { operation: 0, report: 0, targets: 0, capture: 0 }
  const hashes: Array<string | null> = []
  let original: unknown, stack: string | undefined
  /** 未知依赖异常保持原对象和stack供上层传播核对。 */
  async function actual<T>(work: () => Promise<T>): Promise<T> {
    try { return await work() } catch (error) {
      original = error
      stack = error instanceof Error ? error.stack : undefined
      throw error
    }
  }
  const deps: Dependencies = { query: {
    findOperation(id) { calls.operation++; return actual(() => f.native.query.findOperation(id)) },
    findByReport(id) { calls.report++; return actual(() => f.native.query.findByReport(id)) },
    listTargets(id) { calls.targets++; return actual(() => f.native.query.listTargets(id)) },
  }, capture: { captureReport(command) {
    calls.capture++
    hashes.push(command.sha256)
    return actual(() => f.native.capture.captureReport(command))
  } }, objects: f.recorder.objects }
  return { deps, calls, hashes, original: () => original, stack: () => stack }
}

/** 捕获只允许已有原生合同的字段；真实返回行还须与独立期望的操作行一致。 */
async function captured(f: Fixture, result: MediaCleanupOperationRow, hash: string | null, before = f.before) {
  const expected = expectedPrepareCapture(before, f.operation, hash)
  expect(result).toEqual(expected.media_cleanup_operations.find(o => o.id === f.operation.id))
  expect(await prepareSnapshot(f.h)).toEqual(expected)
  // 准备只逻辑捕获，账务、通知、审计、原上传hash与退款状态不被偷偷写回。
  for (const table of ['users', 'credit_ledger', 'credit_grants', 'credit_allocations', 'admin_audit', 'email_outbox']) {
    expect(expected[table]).toEqual(before[table])
  }
  expect((await prepareSnapshot(f.h)).uploads.map(u => [u.id, u.sha256])).toEqual(before.uploads.map(u => [u.id, u.sha256]))
}

/** 后继真实工厂注册才产生服务验收；本文件不导入未来实现、不注册替代服务。 */
export function registerMediaCleanupPrepareContract(backend: BusinessBackend, factory: Factory) {
  describe(`${backend} 冻结来源哈希与原生准备合同`, () => {
    for (const mode of ['unknown', 'known', 'empty_hash', 'empty_key', 'expired', 'historical_missing_upload'] as const) {
      it(`${mode}：沿冻结来源准备并真实capture，完整十六表与非目标保持`, async () => {
        const f = await setupCleanupPrepareFixture(backend, mode)
        try {
          const observed = observe(f)
          const hash = mode === 'expired' || mode === 'historical_missing_upload' ? null : mode === 'empty_hash' ? '' : prepareDigest
          await captured(f, await factory(observed.deps)(f.operation.id, prepareNow), hash)
          expect(observed.calls).toEqual({ operation: 1, report: 0, targets: 0, capture: 1 })
          expect(observed.hashes).toEqual([hash])
          expect(f.recorder.keys).toEqual(mode === 'unknown' ? ['uploads/frozen'] : mode === 'empty_key' ? [''] : [])
        } finally { await f.h.close() }
      })
    }

    it('真实对象不存在仍capture NULL，不虚构404或擅自扩大来源', async () => {
      const f = await setupCleanupPrepareFixture(backend)
      try {
        f.recorder.missing()
        const observed = observe(f)
        await captured(f, await factory(observed.deps)(f.operation.id, prepareNow), null)
        expect(observed.hashes).toEqual([null])
        expect(f.recorder.keys).toEqual(['uploads/frozen'])
      } finally { await f.h.close() }
    })

    for (const remove of ['source', 'account'] as const) it(`认领后实际${remove}删除仍按冻结key读取和capture`, async () => {
      const f = await setupCleanupPrepareFixture(backend)
      try {
        if (remove === 'source') await f.deleteSource()
        else await f.deleteAccount()
        expect(await f.native.access.findOwned('source', 'owner')).toBeNull()
        const before = await prepareSnapshot(f.h), observed = observe(f)
        expect(before.media_cleanup_operations).toEqual(f.before.media_cleanup_operations)
        await captured(f, await factory(observed.deps)(f.operation.id, prepareNow), prepareDigest, before)
        expect(f.recorder.keys).toEqual(['uploads/frozen'])
        expect(observed.hashes).toEqual([prepareDigest])
        if (remove === 'account') expect(await f.native.query.listTargets(f.operation.id)).toEqual([
          { operation_id: f.operation.id, kind: 'upload', target_id: 'upload', user_id: 'owner', r2_key: 'uploads/frozen',
            poster_key: null, refund_required: 0, notify_owner: 0, captured_live: 0 },
        ])
      } finally { await f.h.close() }
    })

    for (const invalid of ['missing', 'kind', 'action'] as const) it(`${invalid}计划明确拒绝，零get/capture/副作用`, async () => {
      const f = await setupCleanupPrepareFixture(backend)
      try {
        // kind/action为显式异常持久状态诊断，不声称正常reserve会创建这些组合。
        if (invalid === 'kind') await f.h.database.execute("UPDATE media_cleanup_operations SET kind='retention_upload'")
        if (invalid === 'action') await f.h.database.execute("UPDATE media_cleanup_operations SET action='reject'")
        const before = await prepareSnapshot(f.h), observed = observe(f)
        await expect(factory(observed.deps)(invalid === 'missing' ? 'absent' : f.operation.id, prepareNow)).rejects.toThrow()
        expect(observed.calls).toEqual({ operation: 1, report: 0, targets: 0, capture: 0 })
        expect(f.recorder.keys).toEqual([])
        expect(await prepareSnapshot(f.h)).toEqual(before)
      } finally { await f.h.close() }
    })

    for (const phase of ['get', 'stream'] as const) it(`${phase}原对象stack传播，不capture且十六表零写`, async () => {
      const f = await setupCleanupPrepareFixture(backend)
      const error = new Error(`controlled Storage ${phase} failure`), stack = error.stack
      try {
        if (phase === 'get') f.recorder.failGet(error)
        else f.recorder.failStream(error)
        const observed = observe(f)
        await expect(factory(observed.deps)(f.operation.id, prepareNow)).rejects.toBe(error)
        expect(error.stack).toBe(stack)
        expect(f.recorder.keys).toEqual(['uploads/frozen'])
        expect(observed.calls.capture).toBe(0)
        expect(await prepareSnapshot(f.h)).toEqual(f.before)
      } finally { await f.h.close() }
    })

    it('实际operation查询驱动错误原对象stack传播，零get或capture', async () => {
      const f = await setupCleanupPrepareFixture(backend)
      let renamed = false
      try {
        await f.h.database.execute('ALTER TABLE media_cleanup_operations RENAME TO prepare_query_unavailable')
        renamed = true
        const observed = observe(f)
        const error: unknown = await factory(observed.deps)(f.operation.id, prepareNow).catch((error: unknown) => error)
        expect(error).toBeInstanceOf(Error)
        expect(error).toBe(observed.original())
        expect(error instanceof Error ? error.stack : undefined).toBe(observed.stack())
        expect(observed.stack()).toBeTruthy()
        expect(observed.calls.capture).toBe(0)
        expect(f.recorder.keys).toEqual([])
        await f.h.database.execute('ALTER TABLE prepare_query_unavailable RENAME TO media_cleanup_operations')
        renamed = false
        expect(await prepareSnapshot(f.h)).toEqual(f.before)
      } finally {
        if (renamed) await f.h.database.execute('ALTER TABLE prepare_query_unavailable RENAME TO media_cleanup_operations')
        await f.h.close()
      }
    })

    for (const stage of ['prepared', 'completed'] as const) it(`${stage}只返回真实原阶段，旧NULL目标不读或重算`, async () => {
      const f = await setupCleanupPrepareFixture(backend)
      try {
        await f.native.capture.captureReport({ operationId: f.operation.id, sha256: prepareDigest, now: prepareNow })
        if (stage === 'completed') {
          await f.native.failure.fail({ generationId: 'source', code: 'content_removed', message: 'Removed', now: prepareNow })
          expect((await f.native.finish.finishReport({ operationId: f.operation.id, now: prepareNow })).kind).toBe('completed')
        }
        // 明确历史未知分类边界；只为证明prepare阶段重放不额外读取目标，不绕过executor门禁。
        await f.h.database.execute('UPDATE media_cleanup_targets SET captured_live=NULL')
        const before = await prepareSnapshot(f.h), observed = observe(f)
        const expected = before.media_cleanup_operations.find(o => o.id === f.operation.id)
        expect(expected?.status).toBe(stage)
        expect(await factory(observed.deps)(f.operation.id, '2099')).toEqual(expected)
        expect(observed.calls).toEqual({ operation: 1, report: 0, targets: 0, capture: 0 })
        expect(f.recorder.keys).toEqual([])
        expect(await prepareSnapshot(f.h)).toEqual(before)
      } finally { await f.h.close() }
    })

    it('显式异常上传hash改写被真实capture拒绝，原驱动/资格错不变成功且全表零新写', async () => {
      const f = await setupCleanupPrepareFixture(backend)
      try {
        // 已采用hash不可变；这是实际SQL造成的损坏状态，不是合法writer或新hash更新能力。
        await f.h.database.execute("UPDATE uploads SET sha256='corrupt-after-reserve' WHERE id='upload'")
        const before = await prepareSnapshot(f.h), observed = observe(f)
        const error: unknown = await factory(observed.deps)(f.operation.id, prepareNow).catch((error: unknown) => error)
        expect(error).toBeInstanceOf(Error)
        expect(error).toBe(observed.original())
        expect(error instanceof Error ? error.stack : undefined).toBe(observed.stack())
        expect(observed.stack()).toBeTruthy()
        expect(observed.hashes).toEqual([prepareDigest])
        expect(f.recorder.keys).toEqual(['uploads/frozen'])
        expect(await prepareSnapshot(f.h)).toEqual(before)
      } finally { await f.h.close() }
    })

    it('get门关闭时第二真实认领事务完成，才释放外部调用并实际capture', async () => {
      const f = await setupCleanupPrepareFixture(backend), gate = f.recorder.pause(), observed = observe(f)
      let task: Promise<MediaCleanupOperationRow> | undefined
      const events: string[] = []
      try {
        task = factory(observed.deps)(f.operation.id, prepareNow)
        await Promise.race([gate.reached, task.then(() => { throw new Error('Prepare missed external get boundary') })])
        events.push('get:paused')
        expect(observed.calls.capture).toBe(0)
        expect(await prepareSnapshot(f.h)).toEqual(f.before)
        const second = await f.native.claims.reserveReport({ reportId: 'prepare', action: 'remove', generationId: null,
          adminId: 'later-admin', note: 'later-note', now: '2099' })
        expect(second).toEqual({ kind: 'existing', operation: f.operation })
        events.push('second:committed')
        expect(events).toEqual(['get:paused', 'second:committed'])
        expect(await prepareSnapshot(f.h)).toEqual(f.before)
        gate.release()
        events.push('get:released')
        await captured(f, await task, prepareDigest)
        expect(events).toEqual(['get:paused', 'second:committed', 'get:released'])
        expect(observed.hashes).toEqual([prepareDigest])
      } finally {
        gate.release()
        await Promise.allSettled([task])
        await f.h.close()
      }
    })
  })
}
