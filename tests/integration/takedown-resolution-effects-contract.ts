import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AdminAuditStore } from '../../src/server/admin-audit-store'
import type { NotificationDependencies } from '../../src/server/notifications'
import type { TakedownResolutionResult } from '../../src/server/takedown-resolution'
import type { BusinessBackend } from './business-harness'
import { setupTakedownResolutionEffectsFixture, expectedResolutionAudit, resolutionEmailView,
  resolutionSnapshot, type EffectsAuditIdentity } from './takedown-resolution-effects-fixture'

type Fixture = Awaited<ReturnType<typeof setupTakedownResolutionEffectsFixture>>
type Snapshot = Awaited<ReturnType<typeof resolutionSnapshot>>
export type ResolutionEffectsFactory = (deps: { audit: AdminAuditStore; notifications: NotificationDependencies }) =>
  (result: TakedownResolutionResult, identity: EffectsAuditIdentity) => Promise<void>
const identity = { auditId: 'aud_effects', now: '2035-02-01T12:34:56.000Z' }
const removal = { generationId: 'source', note: '处理说明', generations: 2, uploads: 1, blocked: true }
const reporterEmail = { key: 'takedown_resolved:resolution', template: 'takedown_resolved',
  to: 'reporter@example.com', userId: null, locale: 'en', params: { reportId: 'resolution', outcome: 'removed' },
  status: 'sent', attempts: 1 }
const authorEmail = { key: 'content_removed:resolution:owner', template: 'content_removed',
  to: 'owner@example.com', userId: 'owner', locale: 'en', params: { reportId: 'resolution', videos: 2 },
  status: 'sent', attempts: 1 }

/** 每例使用真实隔离数据库，外部门任务必须在关闭前释放并结算。 */
async function usingFixture(backend: BusinessBackend, run: (f: Fixture) => Promise<void>) {
  const f = await setupTakedownResolutionEffectsFixture(backend)
  try { await run(f) } finally { await f.h.close() }
}

/** effects之前的真实完成作为基线；之后完整十六表仅允许审计/发件箱变化。 */
async function assertBusinessUnchanged(f: Fixture, committed: Snapshot, physical: string[]) {
  const after = await resolutionSnapshot(f.h)
  for (const table of Object.keys(committed).filter(t => !['admin_audit', 'email_outbox'].includes(t))) {
    expect(after[table]).toEqual(committed[table])
  }
  expect([...f.bucket.present]).toEqual(physical)
}

/** 最终重放或业务错误不能触碰任何effects能力，也不能追加持久写入。 */
async function assertNoEffects(f: Fixture, before: Snapshot, physical: string[]) {
  expect(await resolutionSnapshot(f.h)).toEqual(before)
  expect([...f.bucket.present]).toEqual(physical)
  expect(f.calls).toEqual({ audit: 0, query: 0, enqueue: 0 })
  expect(f.events).toEqual([])
  expect(f.send).not.toHaveBeenCalled()
}

/** 独立审计行全字段与稳定邮件字段；不从actual行构造预期。 */
async function assertRemovedEffects(f: Fixture, detail = removal) {
  expect(await f.auditRows()).toEqual([expectedResolutionAudit(identity, detail)])
  expect((await f.emailRows()).map(resolutionEmailView)).toEqual([authorEmail, reporterEmail])
  expect(f.calls).toEqual({ audit: 1, query: 1, enqueue: 1 })
  expect(f.send).toHaveBeenCalledTimes(2)
  expect(f.events).toEqual(['audit:start', 'audit:done', 'query:start', 'query:done',
    'enqueue:start', 'enqueue:done', 'send:start', 'send:done', 'send:start', 'send:done'])
}

/** 仅结构合同，后继真实实现双库注册后才取得业务red/green。 */
export function takedownResolutionEffectsContract(backend: BusinessBackend, factory: ResolutionEffectsFactory) {
  describe(`${backend}提交后决议效果`, () => {
    afterEach(() => vi.restoreAllMocks())

    it('真实remove完成赢家按旧详情审计后通知，调用时ID/时间不替换为完成时间', async () => {
      await usingFixture(backend, async f => {
        const result = await f.resolve()
        expect(result).toMatchObject({ kind: 'completed', action: 'remove' })
        const committed = await resolutionSnapshot(f.h), physical = [...f.bucket.present]
        await factory(f.deps)(result, identity)
        await assertRemovedEffects(f)
        await assertBusinessUnchanged(f, committed, physical)
      })
    })

    it('认领后另一次请求不覆盖冻结actor/note/source；审计仍原计划', async () => {
      await usingFixture(backend, async f => {
        await f.reserve()
        const result = await f.resolve({ adminId: 'later-admin', note: '后来说明', generationId: 'source' })
        expect(result).toMatchObject({ kind: 'completed', operation: {
          admin_id: 'resolution-admin', resolution_note: '处理说明', source_id: 'source', report_id: 'resolution',
        } })
        const committed = await resolutionSnapshot(f.h), physical = [...f.bucket.present]
        await factory(f.deps)(result, identity)
        await assertRemovedEffects(f)
        await assertBusinessUnchanged(f, committed, physical)
      })
    })

    it('真实NULL说明在审计detail仍为空串，不夹带owners', async () => {
      await usingFixture(backend, async f => {
        const result = await f.resolve({ note: null })
        expect(result).toMatchObject({ kind: 'completed', operation: { resolution_note: null } })
        const committed = await resolutionSnapshot(f.h), physical = [...f.bucket.present]
        await factory(f.deps)(result, identity)
        await assertRemovedEffects(f, { ...removal, note: '' })
        await assertBusinessUnchanged(f, committed, physical)
      })
    })

    it('reject来源可空，只审计generationId/note并通知举报人，不附移除统计', async () => {
      await usingFixture(backend, async f => {
        await f.addReport('reject', null)
        const result = await f.resolve({ reportId: 'reject', action: 'reject', note: '驳回原因' })
        expect(result).toMatchObject({ kind: 'completed', action: 'reject', operation: { source_id: null } })
        const committed = await resolutionSnapshot(f.h), physical = [...f.bucket.present]
        await factory(f.deps)(result, identity)
        expect(await f.auditRows()).toEqual([expectedResolutionAudit(identity,
          { generationId: null, note: '驳回原因' }, { reportId: 'reject', outcome: 'rejected' })])
        expect((await f.emailRows()).map(resolutionEmailView)).toEqual([{ ...reporterEmail,
          key: 'takedown_resolved:reject', params: { reportId: 'reject', outcome: 'rejected' } }])
        expect(f.calls).toEqual({ audit: 1, query: 0, enqueue: 1 })
        expect(f.send).toHaveBeenCalledTimes(1)
        await assertBusinessUnchanged(f, committed, physical)
      })
    })

    it('真实历史删除report只跳过举报人，稳定ID仍通知冻结作者', async () => {
      await usingFixture(backend, async f => {
        await f.reserve()
        await f.removeReportHistory()
        const result = await f.resolve()
        expect(result).toMatchObject({ kind: 'completed', report: null })
        const committed = await resolutionSnapshot(f.h), physical = [...f.bucket.present]
        await factory(f.deps)(result, identity)
        expect(await f.auditRows()).toEqual([expectedResolutionAudit(identity, removal)])
        expect((await f.emailRows()).map(resolutionEmailView)).toEqual([authorEmail])
        expect(f.calls).toEqual({ audit: 1, query: 1, enqueue: 1 })
        expect(f.send).toHaveBeenCalledTimes(1)
        await assertBusinessUnchanged(f, committed, physical)
      })
    })

    it('report存在保留本人作者排除与举报人locale，不新增收件人政策', async () => {
      await usingFixture(backend, async f => {
        await f.h.database.execute("UPDATE takedown_requests SET reporter_user_id='owner',locale='zh' WHERE id='resolution'")
        const result = await f.resolve()
        const committed = await resolutionSnapshot(f.h), physical = [...f.bucket.present]
        await factory(f.deps)(result, identity)
        expect(await f.auditRows()).toEqual([expectedResolutionAudit(identity, removal)])
        expect((await f.emailRows()).map(resolutionEmailView)).toEqual([{ ...reporterEmail, userId: 'owner', locale: 'zh' }])
        expect(f.calls).toEqual({ audit: 1, query: 0, enqueue: 1 })
        await assertBusinessUnchanged(f, committed, physical)
      })
    })

    for (const action of ['remove', 'reject'] as const) it(`${action}最终existing零effects，不重发审计通知`, async () => {
      await usingFixture(backend, async f => {
        await f.resolve({ action })
        const result = await f.resolve({ action, adminId: 'later', note: '后来' })
        expect(result.kind).toBe('existing')
        const committed = await resolutionSnapshot(f.h), physical = [...f.bucket.present]
        await factory(f.deps)(result, identity)
        await assertNoEffects(f, committed, physical)
      })
    })

    for (const kind of ['invalid_action', 'note_required', 'not_found', 'already_resolved',
      'generation_not_found', 'conflict'] as const) it(`${kind}真实领域结果零effects`, async () => {
      await usingFixture(backend, async f => {
        let result: TakedownResolutionResult
        switch (kind) {
          case 'invalid_action':
            // 故意将未受信非法动作送入领域校验，不能手造错误结果。
            // @ts-expect-error 测试非法外部动作
            result = await f.resolve({ action: 'invalid' })
            break
          case 'note_required': result = await f.resolve({ action: 'reject', note: ' ' }); break
          case 'not_found': result = await f.resolve({ reportId: 'missing' }); break
          case 'already_resolved':
            await f.h.database.execute("UPDATE takedown_requests SET status='rejected' WHERE id='resolution'")
            result = await f.resolve()
            break
          case 'generation_not_found': result = await f.resolve({ generationId: 'missing' }); break
          case 'conflict':
            await f.reserve({ action: 'reject' })
            result = await f.resolve()
            break
        }
        expect(result).toEqual({ kind })
        const committed = await resolutionSnapshot(f.h), physical = [...f.bucket.present]
        await factory(f.deps)(result, identity)
        await assertNoEffects(f, committed, physical)
      })
    })

    it('同bucket get门外第二真实调用完成后释放第一，唯一完成赢家审计通知', async () => {
      await usingFixture(backend, async f => {
        const gate = f.bucket.pauseGet()
        const first = f.resolve()
        try {
          await gate.reached
          const second = await f.resolve({ adminId: 'later', note: '后来' })
          expect(second.kind).toBe('completed')
          expect(await f.dependencies.query.findByReport('resolution')).toMatchObject({ status: 'completed' })
          gate.release()
          const replay = await first
          expect(replay.kind).toBe('existing')
          const committed = await resolutionSnapshot(f.h), physical = [...f.bucket.present]
          const apply = factory(f.deps)
          await apply(second, identity)
          await apply(replay, { ...identity, auditId: 'aud_replay' })
          await assertRemovedEffects(f)
          expect(f.bucket.gets).toEqual(['uploads/frozen', 'uploads/frozen'])
          await assertBusinessUnchanged(f, committed, physical)
        } finally { gate.release(); await first }
      })
    })

    for (const failure of ['primary', 'check'] as const) it(`真实audit ${failure}原错保留完成/退款/物理删除，不通知也不自动补发`, async () => {
      await usingFixture(backend, async f => {
        const result = await f.resolve()
        expect(result.kind).toBe('completed')
        if (failure === 'primary') await f.seedAudit({ ...identity, adminUserId: 'old-admin',
          action: 'old.action', targetType: 'old', targetId: 'old', detail: { original: true } })
        else await f.installInsertFailure('admin_audit')
        const committed = await resolutionSnapshot(f.h), physical = [...f.bucket.present]
        const error: unknown = await factory(f.deps)(result, identity).catch((error: unknown) => error)
        const original = f.errors.at(-1)
        expect(error).toBeInstanceOf(Error)
        expect(error).toBe(original?.error)
        expect(error instanceof Error ? error.stack : undefined).toBe(original?.stack)
        expect(original?.stack).toBeTruthy()
        expect(original?.stage).toBe('audit')
        if (f.h.d1) expect(error instanceof Error ? error.message : '').toContain(failure === 'primary'
          ? 'UNIQUE constraint failed: admin_audit.id' : 'CHECK constraint failed: effects_admin_audit_check')
        else expect(error).toMatchObject({ code: failure === 'primary' ? '23505' : '23514',
          constraint: failure === 'primary' ? 'admin_audit_pkey' : 'effects_admin_audit_check' })
        expect(f.calls).toEqual({ audit: 1, query: 0, enqueue: 0 })
        expect(f.send).not.toHaveBeenCalled()
        expect(await resolutionSnapshot(f.h)).toEqual(committed)
        expect([...f.bucket.present]).toEqual(physical)
        const existing = await f.resolve()
        expect(existing.kind).toBe('existing')
        await factory(f.deps)(existing, { ...identity, auditId: 'aud_after_failure' })
        expect(f.calls).toEqual({ audit: 1, query: 0, enqueue: 0 })
        expect(await resolutionSnapshot(f.h)).toEqual(committed)
      })
    })

    for (const failure of ['outbox', 'mailer'] as const) it(`${failure}沿既有best-effort，不撤审计或已提交业务`, async () => {
      await usingFixture(backend, async f => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => {})
        const result = await f.resolve()
        const committed = await resolutionSnapshot(f.h), physical = [...f.bucket.present]
        const sendError = new Error('controlled-mailer')
        if (failure === 'outbox') await f.installInsertFailure('email_outbox')
        else f.failMailer(sendError)
        await expect(factory(f.deps)(result, identity)).resolves.toBeUndefined()
        expect(await f.auditRows()).toEqual([expectedResolutionAudit(identity, removal)])
        expect(f.calls).toEqual({ audit: 1, query: 1, enqueue: 1 })
        const original = f.errors.at(-1)
        expect(original?.stack).toBeTruthy()
        if (failure === 'outbox') {
          expect(original?.stage).toBe('enqueue')
          expect(log).toHaveBeenCalledWith('email enqueue failed',
            ['takedown_resolved:resolution', 'content_removed:resolution:owner'], original?.error)
          expect(await f.emailRows()).toEqual([])
          expect(f.send).not.toHaveBeenCalled()
        } else {
          expect(original?.error).toBe(sendError)
          expect(original?.stack).toBe(sendError.stack)
          expect((await f.emailRows()).map(resolutionEmailView)).toEqual([
            { ...authorEmail, status: 'pending' }, { ...reporterEmail, status: 'pending' },
          ])
          expect(f.send).toHaveBeenCalledTimes(2)
        }
        await assertBusinessUnchanged(f, committed, physical)
      })
    })

    for (const field of ['admin_id', 'report_id'] as const) it(`显式异常持久${field}缺失必须诊断，不造身份或发送`, async () => {
      await usingFixture(backend, async f => {
        const completed = await f.resolve()
        if (completed.kind !== 'completed') throw new Error('Expected actual native completion')
        // 仅模拟schema允许的异常历史，不声称合法writer会清空不可变身份。
        await f.h.database.execute(`UPDATE media_cleanup_operations SET ${field}=NULL WHERE id='report:resolution'`)
        const operation = await f.dependencies.query.findOperation('report:resolution')
        if (!operation) throw new Error('Missing actual persisted operation')
        const committed = await resolutionSnapshot(f.h), physical = [...f.bucket.present]
        await expect(factory(f.deps)({ ...completed, operation }, identity)).rejects.toThrow()
        await assertNoEffects(f, committed, physical)
      })
    })
  })
}
