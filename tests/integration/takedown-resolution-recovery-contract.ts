import { describe, expect, it } from 'vitest'
import type { MediaCleanupOperationRow } from '../../src/server/media-cleanup-store'
import { executeMediaCleanup } from '../../src/server/media-cleanup-executor'
import type { BusinessBackend } from './business-harness'
import { setupTakedownResolutionFixture, resolutionSnapshot, resolutionNow, prepareDigest, expectedPrepareCapture } from './takedown-resolution-fixture'
import { observeResolution, expectedResolutionOperation, assertResolutionRemoved,
  type ResolutionFactory, type ResolutionResult } from './takedown-resolution-action-contract'

type Fixture = Awaited<ReturnType<typeof setupTakedownResolutionFixture>>
type Snapshot = Awaited<ReturnType<typeof resolutionSnapshot>>

/** 只包裹真实依赖以记录原异常，不替换返回值、SQL或业务资格。 */
function watch<Args extends unknown[], Result>(invoke: (...args: Args) => Promise<Result>) {
  let original: unknown, stack: string | undefined
  return {
    original: () => original, stack: () => stack,
    async invoke(...args: Args): Promise<Result> {
      try { return await invoke(...args) } catch (error) {
        original = error
        stack = error instanceof Error ? error.stack : undefined
        throw error
      }
    },
  }
}

/** 原生认领及捕获建立真实prepared；独立期望含十六表，不假造后继领域返回。 */
export async function prepareResolutionRecoveryFixture(f: Fixture, prepare = true) {
  const claim = await f.reserve()
  expect(claim).toEqual({ kind: 'reserved', operation: expectedResolutionOperation(f.command) })
  if (claim.kind !== 'reserved') throw new Error('Expected native recovery reservation')
  const before = await resolutionSnapshot(f.h)
  if (!prepare) return claim.operation
  const captured = await f.dependencies.capture.captureReport({ operationId: claim.operation.id, sha256: prepareDigest, now: resolutionNow })
  expect(await resolutionSnapshot(f.h)).toEqual(expectedPrepareCapture(before, claim.operation, prepareDigest))
  return captured.operation
}

/** 已真实退款DELETE或原子注销后，财务基线固定；只允许实际捕获与finish字段变化。 */
export async function assertRecoveryFinished(f: Fixture, result: ResolutionResult, before: Snapshot,
  operation: MediaCleanupOperationRow, expected: { generations: number; uploads: number; retainOutputs?: boolean }) {
  const { generations, uploads, retainOutputs = false } = expected
  const prepared = operation.status === 'reserved' ? expectedPrepareCapture(before, operation, prepareDigest) : before
  const completed = { ...operation, sha256: prepareDigest, status: 'completed', prepared_at: resolutionNow, completed_at: resolutionNow }
  const oldReport = before.takedown_requests.find(r => r.id === f.reportId)
  const report = oldReport ? { ...oldReport, status: 'removed', generation_id: 'source', resolved_by: f.command.adminId,
    resolution_note: f.command.note, resolved_at: resolutionNow } : null
  expect(result).toEqual({ kind: 'completed', action: 'remove', operation: completed, report,
    generations, uploads, blocked: true, owners: generations ? [{ userId: 'owner', videos: generations }] : [] })
  expect(await resolutionSnapshot(f.h)).toEqual({ ...prepared,
    media_cleanup_operations: prepared.media_cleanup_operations.map(o => o.id === operation.id ? completed : o),
    takedown_requests: prepared.takedown_requests.map(r => r.id === f.reportId ? report : r),
    generations: prepared.generations.map(g => ['source', 'finished'].includes(String(g.id))
      ? { ...g, output_r2_key: null, share_poster_key: null, updated_at: resolutionNow } : g),
  })
  const remaining = ['uploads/isolated', 'outputs/isolated', 'posters/isolated']
  if (retainOutputs) remaining.push('outputs/final', 'outputs/poster')
  expect(f.bucket.present).toEqual(new Set(remaining))
  for (const user of before.users) {
    expect(before.credit_ledger.filter(l => l.user_id === user.id).reduce((n, l) => n + Number(l.delta), 0)).toBe(user.credits)
    expect(before.credit_grants.filter(g => g.user_id === user.id).reduce((n, g) => n + Number(g.remaining), 0)).toBe(user.credits)
  }
}

/** 精确核对未知错误身份及stack，不能只比字符串或将失败视为业务kind。 */
function assertOriginal(error: unknown, observed: { original(): unknown; stack(): string | undefined }) {
  expect(error).toBeInstanceOf(Error)
  expect(error).toBe(observed.original())
  expect(error instanceof Error ? error.stack : undefined).toBe(observed.stack())
  expect(observed.stack()).toBeTruthy()
}

/** 同一真实finish事务尾部分别制造CHECK/UNIQUE，不伪造完成或回滚已删物理对象。 */
async function installUniqueTail(f: Fixture) {
  await f.h.database.execute('CREATE TABLE resolution_unique_tail(marker TEXT UNIQUE)')
  await f.h.database.execute("INSERT INTO resolution_unique_tail VALUES ('duplicate')")
  if (f.h.d1) {
    await f.h.database.execute(`CREATE TRIGGER resolution_unique_tail AFTER UPDATE ON media_cleanup_operations
      WHEN NEW.id='report:resolution' AND NEW.status='completed'
      BEGIN INSERT INTO resolution_unique_tail VALUES ('duplicate'); END`)
  } else {
    await f.h.database.execute(`CREATE FUNCTION resolution_unique_tail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.id='report:resolution' AND NEW.status='completed' THEN
      INSERT INTO resolution_unique_tail VALUES ('duplicate'); END IF; RETURN NEW; END $$`)
    await f.h.database.execute(`CREATE TRIGGER resolution_unique_tail AFTER UPDATE ON media_cleanup_operations
      FOR EACH ROW EXECUTE FUNCTION resolution_unique_tail()`)
  }
}

/** 未注册的恢复合同，后继真实Factory才运行领域业务红绿；不接HTTP或effects。 */
export function registerTakedownResolutionRecoveryContract(backend: BusinessBackend, factory: ResolutionFactory) {
  describe(`${backend} 下架决议持久恢复合同`, () => {
    for (const phase of ['get', 'stream'] as const) it(`${phase}原对象stack，reserved零新写，恢复后沿原认领完成`, async () => {
      const f = await setupTakedownResolutionFixture(backend)
      try {
        await prepareResolutionRecoveryFixture(f, false)
        const before = await resolutionSnapshot(f.h), observed = observeResolution(f)
        const error = new Error(`controlled ${phase}`), stack = error.stack
        if (phase === 'get') f.bucket.failGet(error)
        else f.bucket.failStream(error)
        await expect(factory(observed.deps)(f.command)).rejects.toBe(error)
        expect(error.stack).toBe(stack)
        expect(await resolutionSnapshot(f.h)).toEqual(before)
        expect(observed.calls).toEqual({ claim: 1, capture: 0, identity: 0, fail: 0, history: 0, finish: 0 })
        expect(f.bucket.deletes).toEqual([])
        f.bucket.recoverRead()
        expect(await factory(f.dependencies)({ ...f.command, adminId: 'later', note: '后来说明' }))
          .toMatchObject({ kind: 'completed', action: 'remove', generations: 2, uploads: 1,
            operation: { admin_id: f.command.adminId, resolution_note: f.command.note }, owners: [{ userId: 'owner', videos: 2 }] })
        expect(await f.h.read({ userId: 'owner', orderId: 'order', generationId: 'source' }))
          .toEqual({ balance: 20, ledger: 20, grants: 20, order: 'pending', generation: 'failed' })
        expect(f.bucket.gets).toEqual(['uploads/frozen', 'uploads/frozen'])
        expect(f.bucket.present).toEqual(new Set(['uploads/isolated', 'outputs/isolated', 'posters/isolated']))
      } finally { await f.h.close() }
    })

    for (const stage of ['reserved', 'prepared'] as const) for (const removal of ['source', 'account'] as const) {
      it(`${stage}后真实${removal}删除及缺report历史，冻结来源与作者责任仍保留`, async () => {
        const f = await setupTakedownResolutionFixture(backend)
        try {
          const operation = await prepareResolutionRecoveryFixture(f, stage === 'prepared')
          if (removal === 'source') await f.deleteSource()
          else await f.deleteAccount()
          await f.removeReportHistory()
          const before = await resolutionSnapshot(f.h), observed = observeResolution(f)
          const result = await factory(observed.deps)({ ...f.command, adminId: 'later', note: 'changed' })
          const count = stage === 'prepared' ? 2 : removal === 'source' ? 1 : 0
          const fallback = stage === 'reserved' && removal === 'account'
          await assertRecoveryFinished(f, result, before, operation, { generations: count, uploads: fallback ? 0 : 1, retainOutputs: fallback })
          expect(observed.calls.fail).toBe(0)
          expect(observed.calls.history).toBe(stage === 'prepared' && removal === 'source' ? 1 : 0)
          const completed = await resolutionSnapshot(f.h), deletes = [...f.bucket.deletes], gets = [...f.bucket.gets]
          if (result.kind !== 'completed') throw new Error('Expected real completion')
          expect(await factory(f.dependencies)(f.command)).toEqual({ kind: 'existing', operation: result.operation, report: null })
          expect(await resolutionSnapshot(f.h)).toEqual(completed)
          expect(f.bucket.deletes).toEqual(deletes)
          expect(f.bucket.gets).toEqual(gets)
        } finally { await f.h.close() }
      })
    }

    it('当前report改来源不改冻结计划，明确不同generation/action仍真实冲突', async () => {
      const f = await setupTakedownResolutionFixture(backend)
      try {
        await prepareResolutionRecoveryFixture(f)
        await f.h.database.execute("UPDATE takedown_requests SET generation_id='isolated' WHERE id='resolution'")
        const before = await resolutionSnapshot(f.h)
        expect(await factory(f.dependencies)({ ...f.command, generationId: 'isolated' })).toEqual({ kind: 'conflict' })
        expect(await factory(f.dependencies)({ ...f.command, action: 'reject' })).toEqual({ kind: 'conflict' })
        expect(await resolutionSnapshot(f.h)).toEqual(before)
        expect(f.bucket.deletes).toEqual([])
        await assertResolutionRemoved(f, await factory(f.dependencies)({ ...f.command, adminId: 'other', note: 'changed' }), 'source', false)
      } finally { await f.h.close() }
    })

    for (const stage of ['prepared', 'completed'] as const) it(`历史NULL目标：${stage}仅合法阶段可纯重放`, async () => {
      const f = await setupTakedownResolutionFixture(backend)
      try {
        const operation = await prepareResolutionRecoveryFixture(f)
        if (stage === 'completed') await executeMediaCleanup(f.dependencies, operation.id, resolutionNow)
        // 显式旧未知来源分类，不代表当前capture会写NULL，也不授予prepared清理权限。
        await f.h.database.execute("UPDATE media_cleanup_targets SET captured_live=NULL WHERE operation_id='report:resolution'")
        const before = await resolutionSnapshot(f.h), observed = observeResolution(f)
        const gets = [...f.bucket.gets], deletes = [...f.bucket.deletes]
        let targetsRead = 0
        const list = observed.deps.query.listTargets
        observed.deps.query.listTargets = id => { targetsRead++; return list(id) }
        if (stage === 'prepared') {
          await expect(factory(observed.deps)(f.command)).rejects.toThrow()
          expect(targetsRead).toBe(1)
        } else {
          const completed = { ...operation, status: 'completed', completed_at: resolutionNow }
          const report = { ...f.before.takedown_requests.find(r => r.id === f.reportId), status: 'removed', generation_id: 'source',
            resolved_by: f.command.adminId, resolution_note: f.command.note, resolved_at: resolutionNow }
          expect(await factory(observed.deps)(f.command)).toEqual({ kind: 'existing', operation: completed, report })
          expect(targetsRead).toBe(0)
        }
        expect(observed.calls.identity).toBe(0)
        expect(observed.calls.fail).toBe(0)
        expect(observed.calls.history).toBe(0)
        expect(observed.calls.capture).toBe(0)
        expect(observed.calls.finish).toBe(stage === 'completed' ? 1 : 0)
        expect(f.bucket.gets).toEqual(gets)
        expect(f.bucket.deletes).toEqual(deletes)
        expect(await resolutionSnapshot(f.h)).toEqual(before)
      } finally { await f.h.close() }
    })

    for (const fault of ['qualification', 'query'] as const) it(`真实退款${fault}原错stack且零删键，撤故障再恢复`, async () => {
      const f = await setupTakedownResolutionFixture(backend)
      let renamed = false
      try {
        await prepareResolutionRecoveryFixture(f)
        if (fault === 'query') {
          await f.h.database.execute('ALTER TABLE credit_ledger RENAME TO refund_history_unavailable')
          renamed = true
        } else {
          // 显式损坏分配资格，保留真正扣费；不是新的合法退款或写入路径。
          await f.h.database.execute("UPDATE credit_allocations SET amount=9 WHERE ledger_key='generation:source'")
        }
        const before = await resolutionSnapshot(f.h, renamed), observed = observeResolution(f)
        const failure = watch(observed.deps.refund.failure.fail)
        observed.deps.refund.failure = { fail: failure.invoke }
        const error: unknown = await factory(observed.deps)(f.command).catch((error: unknown) => error)
        assertOriginal(error, failure)
        expect(await resolutionSnapshot(f.h, renamed)).toEqual(before)
        expect(observed.calls.finish).toBe(0)
        expect(f.bucket.deletes).toEqual([])
        if (renamed) {
          await f.h.database.execute('ALTER TABLE refund_history_unavailable RENAME TO credit_ledger')
          renamed = false
        } else await f.h.database.execute("UPDATE credit_allocations SET amount=10 WHERE ledger_key='generation:source'")
        await assertResolutionRemoved(f, await factory(f.dependencies)(f.command), 'source', false)
      } finally {
        if (renamed) await f.h.database.execute('ALTER TABLE refund_history_unavailable RENAME TO credit_ledger')
        await f.h.close()
      }
    })

    it('部分对象删除原错stack保留已提交退款和删除，恢复沿prepared且不重复入账', async () => {
      const f = await setupTakedownResolutionFixture(backend)
      try {
        const operation = await prepareResolutionRecoveryFixture(f)
        const error = new Error('controlled delete'), stack = error.stack
        f.bucket.failDelete('outputs/poster', error)
        await expect(factory(f.dependencies)(f.command)).rejects.toBe(error)
        expect(error.stack).toBe(stack)
        expect(f.bucket.present.has('outputs/final')).toBe(false)
        expect(f.bucket.present.has('outputs/poster')).toBe(true)
        expect(await f.dependencies.query.findOperation(operation.id)).toEqual(operation)
        const before = await resolutionSnapshot(f.h)
        expect(before.generations.find(g => g.id === 'source')).toMatchObject({ status: 'failed', refunded: 1 })
        expect(await f.h.read({ userId: 'owner', orderId: 'order', generationId: 'source' }))
          .toEqual({ balance: 20, ledger: 20, grants: 20, order: 'pending', generation: 'failed' })
        f.bucket.recoverDelete('outputs/poster')
        const result = await factory(f.dependencies)(f.command)
        await assertRecoveryFinished(f, result, before, operation, { generations: 2, uploads: 1 })
      } finally { await f.h.close() }
    })

    for (const kind of ['check', 'unique'] as const) it(`finish真实尾${kind}原错stack，退款和物理删除不回滚且可恢复`, async () => {
      const f = await setupTakedownResolutionFixture(backend)
      try {
        const operation = await prepareResolutionRecoveryFixture(f)
        if (kind === 'check') await f.installFinishFailure()
        else await installUniqueTail(f)
        const observed = observeResolution(f), finish = watch(observed.deps.finish.finishReport)
        observed.deps.finish = { finishReport: finish.invoke }
        const error: unknown = await factory(observed.deps)(f.command).catch((error: unknown) => error)
        assertOriginal(error, finish)
        expect(String(error)).toContain(kind === 'check' ? 'resolution_tail_check' : 'resolution_unique_tail')
        const before = await resolutionSnapshot(f.h)
        expect(before.media_cleanup_operations.find(o => o.id === operation.id)).toEqual(operation)
        expect(before.takedown_requests).toEqual(f.before.takedown_requests)
        expect(f.bucket.present).toEqual(new Set(['uploads/isolated', 'outputs/isolated', 'posters/isolated']))
        expect(await f.h.read({ userId: 'owner', orderId: 'order', generationId: 'source' }))
          .toEqual({ balance: 20, ledger: 20, grants: 20, order: 'pending', generation: 'failed' })
        if (kind === 'check') await f.recoverFinish()
        else await f.h.database.execute(`DROP TRIGGER resolution_unique_tail${f.h.d1 ? '' : ' ON media_cleanup_operations'}`)
        await assertRecoveryFinished(f, await factory(f.dependencies)(f.command), before, operation, { generations: 2, uploads: 1 })
      } finally { await f.h.close() }
    })

    it('真实reject reserved缺report恢复直接finish，nullable report及stable ID完整重放', async () => {
      const f = await setupTakedownResolutionFixture(backend)
      try {
        const command = { ...f.command, action: 'reject' as const }
        const claim = await f.reserve({ action: 'reject' })
        expect(claim).toEqual({ kind: 'reserved', operation: expectedResolutionOperation(command) })
        await f.removeReportHistory()
        const before = await resolutionSnapshot(f.h), observed = observeResolution(f)
        const operation = { ...expectedResolutionOperation(command), status: 'completed', completed_at: resolutionNow }
        expect(await factory(observed.deps)({ ...command, adminId: 'other', note: 'changed' }))
          .toEqual({ kind: 'completed', action: 'reject', operation, report: null })
        const expected = { ...before, media_cleanup_operations: before.media_cleanup_operations.map(o => o.id === operation.id ? operation : o) }
        expect(await resolutionSnapshot(f.h)).toEqual(expected)
        expect(await factory(observed.deps)(command)).toEqual({ kind: 'existing', operation, report: null })
        expect(await resolutionSnapshot(f.h)).toEqual(expected)
        expect(observed.calls).toEqual({ claim: 2, capture: 0, identity: 0, fail: 0, history: 0, finish: 2 })
        expect(f.bucket.gets).toEqual([])
        expect(f.bucket.deletes).toEqual([])
      } finally { await f.h.close() }
    })
  })
}
