import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderEmail } from '../../src/server/email-templates'
import type { BusinessBackend } from './business-harness'
import { expectedPrepareCapture, prepareDigest } from './takedown-resolution-fixture'
import { expectedResolutionOperation } from './takedown-resolution-action-contract'
import { expectedHttpRemoval, assertHttpSnapshot } from './admin-takedown-resolution-http-action-contract'
import { setupAdminTakedownResolutionHttpFixture, resolutionSnapshot, resolutionNow,
  type TakedownResolutionRouteFactory } from './admin-takedown-resolution-http-fixture'

type Fixture = Awaited<ReturnType<typeof setupAdminTakedownResolutionHttpFixture>>
type Snapshot = Awaited<ReturnType<typeof resolutionSnapshot>>
const originalKeys = ['uploads/frozen', 'outputs/final', 'outputs/poster',
  'uploads/isolated', 'outputs/isolated', 'posters/isolated']
const remainingKeys = ['uploads/isolated', 'outputs/isolated', 'posters/isolated']

/** 已知冻结命令决定完整期望，不从HTTP响应或实际持久行反推身份与统计。 */
function ordinaryExpected(f: Fixture) { return expectedHttpRemoval(f, f.command) }

/** 终态删除之后财务和账号基线已合法提交，只叠加捕获、收尾及既有通知政策。 */
export function expectedHttpTerminalRecovery(f: Fixture, before: Snapshot,
  stage: 'reserved' | 'prepared', removal: 'source' | 'account'): Snapshot {
  const operation = expectedResolutionOperation(f.command)
  const prepared = stage === 'reserved' ? expectedPrepareCapture(before, operation, prepareDigest) : before
  const fallback = stage === 'reserved' && removal === 'account'
  const generations = stage === 'prepared' ? 2 : removal === 'source' ? 1 : 0
  const uploads = fallback ? 0 : 1
  const ordinary = ordinaryExpected(f)
  const audit = { ...ordinary.admin_audit[0], detail: JSON.stringify({ generationId: 'source',
    note: f.command.note ?? '', generations, uploads, blocked: true }) }
  const email = removal === 'account' ? [] : ordinary.email_outbox
    .filter(row => row.template === 'content_removed').map(row => ({ ...row,
      params: JSON.stringify({ reportId: 'resolution', videos: generations }),
      subject: renderEmail('content_removed', { reportId: 'resolution', videos: generations },
        { siteUrl: 'https://fixture.example', locale: 'en' }).subject }))
  return { ...prepared,
    media_cleanup_operations: prepared.media_cleanup_operations.map(o => o.id === operation.id
      ? { ...o, status: 'completed', completed_at: resolutionNow } : o),
    generations: prepared.generations.map(g => ['source', 'finished'].includes(String(g.id))
      ? { ...g, output_r2_key: null, share_poster_key: null, updated_at: resolutionNow } : g),
    admin_audit: [...prepared.admin_audit, audit], email_outbox: [...prepared.email_outbox, ...email],
  }
}

/** 异常前后均保留完整持久快照和非目标集合；不清空调用记录来假装重放。 */
async function unchanged(f: Fixture, before: Snapshot, physical: string[]) {
  await assertHttpSnapshot(f, before)
  expect(f.bucket.present).toEqual(new Set(physical))
}
function zeroNotifications(f: Fixture) {
  expect(f.notificationCalls.query).toBe(0)
  expect(f.notificationCalls.enqueue).toBe(0)
  expect(f.send).not.toHaveBeenCalled()
}
function originalError(f: Fixture, stage: string, expected?: unknown) {
  const observed = [...f.errors].reverse().find(row => row.stage === stage)
  const caught = f.caught()
  expect(caught).toBeInstanceOf(Error)
  expect(caught).toBe(observed?.error)
  expect(caught instanceof Error ? caught.stack : undefined).toBe(observed?.stack)
  expect(observed?.stack).toBeTruthy()
  if (expected) expect(caught).toBe(expected)
}
async function usingFixture(backend: BusinessBackend, factory: TakedownResolutionRouteFactory,
  run: (f: Fixture) => Promise<void>) {
  const f = await setupAdminTakedownResolutionHttpFixture(backend, factory)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(resolutionNow))
  try { await run(f) } finally { vi.useRealTimers(); await f.h.close() }
}
async function errorResponse(response: Response, status = 500, error = 'internal_error') {
  expect(response.status).toBe(status)
  expect(await response.json()).toEqual({ error })
}

/** 未注册的恢复合同；后继真实动作实现才取得HTTP业务红绿。 */
export function registerAdminTakedownResolutionHttpRecoveryContract(
  backend: BusinessBackend, factory: TakedownResolutionRouteFactory,
) {
  describe(`${backend}后台下架HTTP恢复`, () => {
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

    for (const stage of ['reserved', 'prepared'] as const) it(`${stage}沿冻结身份说明来源恢复，不由当前报告或后来管理员重定向`, async () => {
      await usingFixture(backend, factory, async f => {
        if (stage === 'prepared') await f.prepare()
        else await f.reserve()
        await f.h.database.execute("UPDATE takedown_requests SET generation_id='isolated' WHERE id='resolution'")
        const response = await f.request({ action: 'remove', note: '后来说明' }, { user: 'later-admin' })
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true, status: 'removed', generations: 2, uploads: 1, blocked: true })
        await assertHttpSnapshot(f, ordinaryExpected(f))
        expect(f.bucket.present).toEqual(new Set(remainingKeys))
        expect(f.send).toHaveBeenCalledTimes(2)
      })
    })

    for (const stage of ['reserved', 'prepared'] as const) for (const removal of ['source', 'account'] as const) {
      it(`${stage}后真实${removal}删除及缺报告仍可恢复，财务历史与作者责任不丢失`, async () => {
        await usingFixture(backend, factory, async f => {
          if (stage === 'prepared') await f.prepare()
          else await f.reserve()
          if (removal === 'source') await f.deleteSource()
          else await f.deleteAccount()
          await f.removeReportHistory()
          const before = await resolutionSnapshot(f.h)
          const response = await f.request({ action: 'remove', note: '后来说明' }, { user: 'later-admin' })
          const generations = stage === 'prepared' ? 2 : removal === 'source' ? 1 : 0
          const fallback = stage === 'reserved' && removal === 'account'
          expect(response.status).toBe(200)
          expect(await response.json()).toEqual({ ok: true, status: 'removed', generations, uploads: fallback ? 0 : 1, blocked: true })
          await assertHttpSnapshot(f, expectedHttpTerminalRecovery(f, before, stage, removal))
          expect(f.bucket.present).toEqual(new Set(fallback ? [...remainingKeys, 'outputs/final', 'outputs/poster'] : remainingKeys))
          expect(f.send).toHaveBeenCalledTimes(removal === 'source' ? 1 : 0)
          expect(f.calls['failure.fail'] ?? 0).toBe(0)
          expect(f.calls['history.assertMissingRefund'] ?? 0).toBe(stage === 'prepared' && removal === 'source' ? 1 : 0)
        })
      })
    }

    it('缺任务时真实退款历史查询故障不是零退款成功，原错500且零物理删除', async () => {
      await usingFixture(backend, factory, async f => {
        await f.prepare()
        await f.deleteSource()
        await f.removeReportHistory()
        await f.h.database.execute('ALTER TABLE credit_ledger RENAME TO refund_history_unavailable')
        try {
          const before = await resolutionSnapshot(f.h, true)
          await errorResponse(await f.request({ action: 'remove' }))
          originalError(f, 'history.assertMissingRefund')
          expect(await resolutionSnapshot(f.h, true)).toEqual(before)
          expect(f.bucket.present).toEqual(new Set(originalKeys))
          expect(f.bucket.deletes).toEqual([])
          zeroNotifications(f)
        } finally {
          await f.h.database.execute('ALTER TABLE refund_history_unavailable RENAME TO credit_ledger')
        }
        const before = await resolutionSnapshot(f.h)
        expect((await f.request({ action: 'remove' })).status).toBe(200)
        await unchanged(f, expectedHttpTerminalRecovery(f, before, 'prepared', 'source'), remainingKeys)
      })
    })

    for (const body of [{ action: 'reject', note: '驳回' }, { action: 'remove', generationId: 'isolated' }]) {
      it(`冻结计划冲突409且零新写：${JSON.stringify(body)}`, async () => {
        await usingFixture(backend, factory, async f => {
          await f.prepare()
          const before = await resolutionSnapshot(f.h)
          await errorResponse(await f.request(body), 409, 'already_resolved')
          await unchanged(f, before, originalKeys)
          zeroNotifications(f)
          expect(f.bucket.deletes).toEqual([])
          expect(f.calls['audit.append'] ?? 0).toBe(0)
        })
      })
    }

    it('completed同动作严格existing且不扫描目标/读取对象/补effects，反动作409', async () => {
      await usingFixture(backend, factory, async f => {
        expect((await f.request({ action: 'remove', note: f.command.note })).status).toBe(200)
        const expected = ordinaryExpected(f)
        await assertHttpSnapshot(f, expected)
        const gets = [...f.bucket.gets], deletes = [...f.bucket.deletes]
        const calls = { ...f.calls }, sends = f.send.mock.calls.length
        for (const body of [{ action: 'remove' }, { action: 'remove', note: '后来说明' }]) {
          const response = await f.request(body, { user: 'later-admin' })
          expect(response.status).toBe(200)
          expect(await response.json()).toEqual({ ok: true, status: 'removed' })
        }
        await errorResponse(await f.request({ action: 'reject', note: '驳回' }), 409, 'already_resolved')
        await unchanged(f, expected, remainingKeys)
        for (const stage of ['query.listTargets', 'objects.get', 'objects.delete', 'audit.append']) {
          expect(f.calls[stage] ?? 0).toBe(calls[stage] ?? 0)
        }
        expect(f.bucket.gets).toEqual(gets)
        expect(f.bucket.deletes).toEqual(deletes)
        expect(f.send).toHaveBeenCalledTimes(sends)
      })
    })

    it('真实reject完成且报告缺失后同动作仅rejected重放，反动作409且不补effects', async () => {
      await usingFixture(backend, factory, async f => {
        const command = { ...f.command, action: 'reject' as const }
        await f.reserve({ action: 'reject' })
        await f.removeReportHistory()
        const before = await resolutionSnapshot(f.h)
        await f.routeDependencies.resolution.finish.finishReport({ operationId: 'report:resolution', now: resolutionNow })
        const expected: Snapshot = { ...before, media_cleanup_operations: before.media_cleanup_operations.map(o =>
          o.id === 'report:resolution' ? { ...expectedResolutionOperation(command), status: 'completed', completed_at: resolutionNow } : o) }
        const calls = { ...f.calls }
        const response = await f.request({ action: 'reject', note: '后来说明' }, { user: 'later-admin' })
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true, status: 'rejected' })
        await errorResponse(await f.request({ action: 'remove' }), 409, 'already_resolved')
        await unchanged(f, expected, originalKeys)
        for (const stage of ['query.listTargets', 'objects.get', 'objects.delete', 'audit.append']) {
          expect(f.calls[stage] ?? 0).toBe(calls[stage] ?? 0)
        }
        zeroNotifications(f)
      })
    })

    it('真实审计CHECK失败保留完成退款和物理删除，existing不自动补发审计或通知', async () => {
      await usingFixture(backend, factory, async f => {
        await f.installInsertFailure('admin_audit')
        await errorResponse(await f.request({ action: 'remove', note: f.command.note }))
        originalError(f, 'audit.append')
        const expected: Snapshot = { ...ordinaryExpected(f), admin_audit: [], email_outbox: [] }
        await unchanged(f, expected, remainingKeys)
        zeroNotifications(f)
        await f.recoverInsert('admin_audit')
        const response = await f.request({ action: 'remove' }, { user: 'later-admin' })
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true, status: 'removed' })
        await unchanged(f, expected, remainingKeys)
        expect(f.calls['audit.append']).toBe(1)
        zeroNotifications(f)
      })
    })

    for (const phase of ['get', 'delete', 'finish'] as const) it(`${phase}未知原错500及持久边界，恢复只一次退款与完成effects`, async () => {
      await usingFixture(backend, factory, async f => {
        const controlled = new Error(`controlled HTTP ${phase}`)
        if (phase === 'get') { await f.reserve(); f.bucket.failGet(controlled) }
        else {
          await f.prepare()
          if (phase === 'delete') f.bucket.failDelete('outputs/poster', controlled)
          else await f.installFinishFailure()
        }
        const before = await resolutionSnapshot(f.h)
        await errorResponse(await f.request({ action: 'remove', note: '后来说明' }))
        originalError(f, phase === 'get' ? 'objects.get' : phase === 'delete' ? 'objects.delete' : 'finish.finishReport',
          phase === 'finish' ? undefined : controlled)
        if (phase === 'get') await unchanged(f, before, originalKeys)
        else {
          // 退款已提交；完成事务未提交，捕获目标与报告状态仍沿prepared。
          const complete = ordinaryExpected(f)
          const prepared: Snapshot = { ...complete,
            media_cleanup_operations: before.media_cleanup_operations,
            takedown_requests: before.takedown_requests, admin_audit: [], email_outbox: [],
            generations: complete.generations.map(g => g.id === 'finished'
              ? before.generations.find(row => row.id === 'finished')! : g),
          }
          await unchanged(f, prepared, phase === 'finish' ? remainingKeys : [...remainingKeys, 'outputs/poster', 'uploads/frozen'])
        }
        zeroNotifications(f)
        if (phase === 'get') f.bucket.recoverRead()
        else if (phase === 'delete') f.bucket.recoverDelete('outputs/poster')
        else await f.recoverFinish()
        const response = await f.request({ action: 'remove' }, { user: 'later-admin' })
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true, status: 'removed', generations: 2, uploads: 1, blocked: true })
        await unchanged(f, ordinaryExpected(f), remainingKeys)
        expect(f.send).toHaveBeenCalledTimes(2)
      })
    })
  })
}
