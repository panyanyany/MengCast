import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderEmail } from '../../src/server/email-templates'
import type { MediaCleanupReportClaimCommand } from '../../src/server/media-cleanup-store'
import type { BusinessBackend } from './business-harness'
import { expectedPrepareCapture, prepareDigest } from './takedown-resolution-fixture'
import { expectedResolutionOperation } from './takedown-resolution-action-contract'
import { setupAdminTakedownResolutionHttpFixture, resolutionSnapshot, resolutionNow,
  type TakedownResolutionRouteFactory } from './admin-takedown-resolution-http-fixture'

type Fixture = Awaited<ReturnType<typeof setupAdminTakedownResolutionHttpFixture>>
type Snapshot = Awaited<ReturnType<typeof resolutionSnapshot>>
const physicalBefore = ['uploads/frozen', 'outputs/final', 'outputs/poster',
  'uploads/isolated', 'outputs/isolated', 'posters/isolated']
const physicalAfter = ['uploads/isolated', 'outputs/isolated', 'posters/isolated']

/** 只放宽随机邮件ID；时间、业务参数、模板主题和全部投递状态均独立确定。 */
function expectedMail(reportId: string, outcome: 'removed' | 'rejected', author = false) {
  const template = author ? 'content_removed' : 'takedown_resolved'
  const params = author ? { reportId, videos: 2 } : { reportId, outcome }
  const subject = author
    ? renderEmail('content_removed', { reportId, videos: 2 }, { siteUrl: 'https://fixture.example', locale: 'en' }).subject
    : renderEmail('takedown_resolved', { reportId, outcome }, { siteUrl: 'https://fixture.example', locale: 'en' }).subject
  return { id: expect.stringMatching(/^eml_/), dedupe_key: author ? `content_removed:${reportId}:owner` : `takedown_resolved:${reportId}`,
    template, to_email: author ? 'owner@example.com' : 'reporter@example.com', user_id: author ? 'owner' : null,
    locale: 'en', params: JSON.stringify(params), subject, status: 'sent', attempts: 1,
    next_attempt_at: new Date(Date.parse(resolutionNow) + 5 * 60_000).toISOString(),
    provider_message_id: 'effects-provider', last_error: null, created_at: resolutionNow,
    sent_at: resolutionNow, delivery_claim: null }
}

/** 命令只由请求前已知归一输入和可信身份/时间给出，不能从实际HTTP结果反推。 */
function expectedAudit(command: MediaCleanupReportClaimCommand, source: string | null, removed: boolean) {
  const detail = { generationId: source, note: command.note ?? '',
    ...(removed ? { generations: 2, uploads: 1, blocked: true } : {}) }
  return { id: expect.stringMatching(/^aud_/), admin_user_id: command.adminId,
    action: removed ? 'takedown.removed' : 'takedown.rejected', target_type: 'takedown',
    target_id: command.reportId, detail: JSON.stringify(detail), created_at: resolutionNow }
}

/** 独立构造捕获、唯一退款、完成、审计和发件箱全十六表期望。 */
export function expectedHttpRemoval(f: Fixture, command: MediaCleanupReportClaimCommand,
  source: 'source' | 'finished' = 'source'): Snapshot {
  const operation = expectedResolutionOperation(command, source)
  const reserved: Snapshot = { ...f.before,
    media_cleanup_operations: [...f.before.media_cleanup_operations, { ...operation }] }
  const captured = expectedPrepareCapture(reserved, operation, prepareDigest)
  return { ...captured,
    users: captured.users.map(u => u.id === 'owner' ? { ...u, credits: 20 } : u),
    credit_grants: captured.credit_grants.map(g => g.user_id === 'owner' ? { ...g, remaining: 20 } : g),
    credit_ledger: [...captured.credit_ledger, { id: expect.any(String), user_id: 'owner', delta: 10,
      reason: 'generation_refund', ref_id: 'source', idempotency_key: 'generation_refund:source',
      note: 'content_removed', created_at: resolutionNow }],
    generations: captured.generations.map(g => g.id === 'source' ? { ...g, status: 'failed', refunded: 1,
      error_code: 'content_removed', error_message: 'Removed after a takedown request', completed_at: resolutionNow,
      output_r2_key: null, share_poster_key: null, updated_at: resolutionNow } : g.id === 'finished'
      ? { ...g, output_r2_key: null, share_poster_key: null, updated_at: resolutionNow } : g),
    media_cleanup_operations: captured.media_cleanup_operations.map(o => o.id === operation.id
      ? { ...o, status: 'completed', completed_at: resolutionNow } : o),
    takedown_requests: captured.takedown_requests.map(r => r.id === command.reportId ? { ...r,
      status: 'removed', generation_id: source, resolved_by: command.adminId, resolution_note: command.note,
      resolved_at: resolutionNow } : r),
    admin_audit: [...captured.admin_audit, expectedAudit(command, source, true)],
    email_outbox: [...captured.email_outbox, expectedMail(command.reportId, 'removed', true),
      expectedMail(command.reportId, 'removed')],
  }
}

/** 随机行ID不决定比较顺序，不删除或忽略任一持久字段。 */
function ordered(snapshot: Snapshot): Snapshot {
  return { ...snapshot,
    credit_ledger: [...snapshot.credit_ledger].sort((a, b) => String(a.idempotency_key).localeCompare(String(b.idempotency_key))),
    email_outbox: [...snapshot.email_outbox].sort((a, b) => String(a.dedupe_key).localeCompare(String(b.dedupe_key))),
    media_cleanup_operations: [...snapshot.media_cleanup_operations].sort((a, b) => String(a.id).localeCompare(String(b.id))),
  }
}
export async function assertHttpSnapshot(f: Fixture, expected: Snapshot) {
  expect(ordered(await resolutionSnapshot(f.h))).toEqual(ordered(expected))
}

/** 失败边界核全表、完整物理集合与零审计/通知，不只核一个错误码。 */
async function assertNoEffects(f: Fixture, before = f.before) {
  await assertHttpSnapshot(f, before)
  expect(f.bucket.present).toEqual(new Set(physicalBefore))
  expect(f.calls['audit.append'] ?? 0).toBe(0)
  expect(f.notificationCalls).toEqual({ audit: 0, query: 0, enqueue: 0 })
  expect(f.send).not.toHaveBeenCalled()
}

/** 只固定Date，异步驱动timer保持真实；种子及auth后的before来自已接受夹具。 */
async function usingFixture(backend: BusinessBackend, factory: TakedownResolutionRouteFactory,
  run: (f: Fixture) => Promise<void>) {
  const f = await setupAdminTakedownResolutionHttpFixture(backend, factory)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(resolutionNow))
  try { await run(f) } finally { vi.useRealTimers(); await f.h.close() }
}

/** 未注册的共享动作合同；实际HTTP业务红绿留后继生产动作工厂。 */
export function registerAdminTakedownResolutionHttpActionContract(
  backend: BusinessBackend, factory: TakedownResolutionRouteFactory,
) {
  describe(`${backend}后台下架HTTP动作`, () => {
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

    for (const [user, status, code] of [['', 401, 'unauthorized'], ['member', 403, 'forbidden']] as const) {
      it(`${code}先于坏JSON解析和claim`, async () => {
        await usingFixture(backend, factory, async f => {
          const response = await f.request({}, { user, rawBody: '{' })
          expect(response.status).toBe(status)
          expect(await response.json()).toEqual({ error: code })
          expect(f.calls).toEqual({})
          await assertNoEffects(f)
        })
      })
    }

    it('真实管理员撤权/禁用与限定host坏origin无业务访问，不冒称全app CSRF证明', async () => {
      await usingFixture(backend, factory, async f => {
        expect((await f.request({}, { origin: 'https://evil.example' })).status).toBe(403)
        await assertNoEffects(f)
        await f.changeRole('resolution-admin', 'user')
        let before = await resolutionSnapshot(f.h)
        expect((await f.request()).status).toBe(403)
        await assertNoEffects(f, before)
        await f.disableUser('resolution-admin', 'banned')
        before = await resolutionSnapshot(f.h)
        expect((await f.request()).status).toBe(401)
        await assertNoEffects(f, before)
        expect(f.calls).toEqual({})
      })
    })

    const invalid = [
      { name: 'invalid_json', body: {}, rawBody: '{', status: 400, claim: 0 },
      { name: 'invalid_action', body: { action: 'other' }, status: 400, claim: 0 },
      { name: 'invalid_action', body: [], status: 400, claim: 0 },
      { name: 'note_required', body: { action: 'reject', note: '  ' }, status: 400, claim: 0 },
      { name: 'not_found', body: { action: 'remove' }, reportId: 'missing', status: 404, claim: 1 },
      { name: 'generation_not_found', body: { action: 'remove', generationId: 'missing' }, status: 404, claim: 1 },
    ]
    for (const [index, row] of invalid.entries()) it(`错误${index + 1}保留${row.status}/${row.name}`, async () => {
      await usingFixture(backend, factory, async f => {
        const response = await f.request(row.body, { rawBody: row.rawBody, reportId: row.reportId })
        expect(response.status).toBe(row.status)
        expect(await response.json()).toEqual({ error: row.name })
        expect(f.calls['claims.reserveReport'] ?? 0).toBe(row.claim)
        await assertNoEffects(f)
      })
    })

    for (const kind of ['legacy', 'conflict'] as const) it(`${kind}映射409/already_resolved，不把未知错误归冲突`, async () => {
      await usingFixture(backend, factory, async f => {
        if (kind === 'legacy') await f.h.database.execute("UPDATE takedown_requests SET status='rejected' WHERE id='resolution'")
        else await f.reserve({ action: 'reject' })
        const before = await resolutionSnapshot(f.h)
        const response = await f.request({ action: 'remove' })
        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({ error: 'already_resolved' })
        await assertNoEffects(f, before)
      })
    })

    for (const body of [{ action: 'remove', note: 42 }, { action: 'remove', generationId: {} }]) {
      it(`旧非字符串trim行为仍未知500，不造新字段错误码：${JSON.stringify(body)}`, async () => {
        await usingFixture(backend, factory, async f => {
          const response = await f.request(body)
          expect(response.status).toBe(500)
          expect(await response.json()).toEqual({ error: 'internal_error' })
          expect(f.caught()).toBeInstanceOf(TypeError)
          expect(f.calls).toEqual({})
          await assertNoEffects(f)
        })
      })
    }

    const variants = [
      { name: '默认来源与空说明', body: { action: 'remove' }, note: null, generationId: null, source: 'source' },
      { name: 'trim与1000截断', body: { action: 'remove', note: `  ${'备'.repeat(1002)}  `, generationId: ' source ' },
        note: '备'.repeat(1000), generationId: 'source', source: 'source' },
      { name: '空白说明和来源转NULL', body: { action: 'remove', note: '  ', generationId: '  ' },
        note: null, generationId: null, source: 'source' },
      { name: '显式成片来源', body: { action: 'remove', generationId: ' finished ', note: ' 说明 ' },
        note: '说明', generationId: 'finished', source: 'finished' },
    ] as const
    for (const row of variants) it(`remove ${row.name}及可信身份/时间，严格首次响应与完整副作用`, async () => {
      await usingFixture(backend, factory, async f => {
        const command = { ...f.command, note: row.note, generationId: row.generationId }
        const response = await f.request({ ...row.body, adminId: 'member', now: '1900', status: 'rejected',
          amount: 0, operationId: 'report:prepare' })
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true, status: 'removed', generations: 2, uploads: 1, blocked: true })
        expect(f.events.find(event => event.stage === 'claims.reserveReport')?.args).toEqual([command])
        await assertHttpSnapshot(f, expectedHttpRemoval(f, command, row.source))
        expect(f.bucket.present).toEqual(new Set(physicalAfter))
        expect(new Set(f.bucket.deleted)).toEqual(new Set(['uploads/frozen', 'outputs/final', 'outputs/poster']))
        expect(f.send).toHaveBeenCalledTimes(2)
      })
    })

    it('reject真实NULL来源，trim说明且响应无移除统计或内部字段', async () => {
      await usingFixture(backend, factory, async f => {
        await f.addReport('no-source', null)
        const before = await resolutionSnapshot(f.h)
        const command: MediaCleanupReportClaimCommand = { ...f.command, reportId: 'no-source', action: 'reject', note: '驳回说明' }
        const response = await f.request({ action: 'reject', note: ' 驳回说明 ' }, { reportId: 'no-source' })
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true, status: 'rejected' })
        expect(f.events.find(event => event.stage === 'claims.reserveReport')?.args).toEqual([command])
        const operation = { ...expectedResolutionOperation(command, null), status: 'completed', completed_at: resolutionNow }
        await assertHttpSnapshot(f, { ...before,
          media_cleanup_operations: [...before.media_cleanup_operations, operation],
          takedown_requests: before.takedown_requests.map(r => r.id === command.reportId ? { ...r, status: 'rejected',
            resolved_by: command.adminId, resolution_note: command.note, resolved_at: resolutionNow } : r),
          admin_audit: [expectedAudit(command, null, false)], email_outbox: [expectedMail('no-source', 'rejected')],
        })
        expect(f.bucket.gets).toEqual([])
        expect(f.bucket.deletes).toEqual([])
        expect(f.bucket.present).toEqual(new Set(physicalBefore))
        expect(f.send).toHaveBeenCalledTimes(1)
      })
    })
  })
}
