import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MediaCleanupOperationRow } from '../../src/server/media-cleanup-store'
import type { TakedownRecoveryStore } from '../../src/server/takedown-recovery-store'
import type { TakedownResolutionDependencies } from '../../src/server/takedown-resolution'
import type { TakedownResolutionEffectsDependencies } from '../../src/server/takedown-resolution-effects'
import { resolveTakedown } from '../../src/server/takedown-resolution'
import { applyTakedownResolutionEffects } from '../../src/server/takedown-resolution-effects'
import { renderEmail } from '../../src/server/email-templates'
import type { BusinessBackend } from './business-harness'
import { setupTakedownRecoveryFixture, recoveryNow, recoveryEligibleBefore } from './takedown-recovery-fixture'
import { expectedResolutionOperation } from './takedown-resolution-action-contract'
import { expectedPrepareCapture, prepareDigest } from './takedown-resolution-fixture'

export type RecoveryFixture = Awaited<ReturnType<typeof setupTakedownRecoveryFixture>>
export type RecoverySnapshot = Awaited<ReturnType<RecoveryFixture['snapshot']>>
export interface RecoveryDependencies {
  store: TakedownRecoveryStore
  resolution: TakedownResolutionDependencies
  effects: TakedownResolutionEffectsDependencies
}
export type RecoveryFactory = (deps: RecoveryDependencies) => (command: { now: string }) => Promise<void>

/** 仅记录实际store参数和结果，不替换SQL、认领资格或错误。 */
export function observeRecoveryStore(f: RecoveryFixture) {
  const scans: Parameters<TakedownRecoveryStore['dueIds']>[0][] = []
  const claims: Parameters<TakedownRecoveryStore['claimAttempt']>[0][] = []
  const results: Array<MediaCleanupOperationRow | null> = []
  const store: TakedownRecoveryStore = {
    async dueIds(command) { scans.push(command); return f.store.dueIds(command) },
    async claimAttempt(command) {
      claims.push(command)
      const result = await f.store.claimAttempt(command)
      results.push(result)
      return result
    },
  }
  return { deps: { ...f.runnerDependencies, store }, scans, claims, results }
}

/** 独立种子推导冻结行，不以实际reserve返回补齐期望。 */
export function recoveryReject(index: number): MediaCleanupOperationRow {
  const reportId = `recovery-reject-${String(index).padStart(3, '0')}`
  return expectedResolutionOperation({ reportId, action: 'reject', generationId: null,
    adminId: 'frozen-recovery-admin', note: `冻结说明:${reportId}`, now: recoveryNow }, null)
}
export function recoveryRemove(f: RecoveryFixture): MediaCleanupOperationRow {
  return expectedResolutionOperation({ ...f.command, now: recoveryNow })
}

/** 只排序随机身份表；完整保留所有行和字段，稳定业务键决定比较顺序。 */
export function orderedRecovery(snapshot: RecoverySnapshot): RecoverySnapshot {
  return { ...snapshot,
    credit_ledger: [...snapshot.credit_ledger].sort((a, b) => String(a.idempotency_key).localeCompare(String(b.idempotency_key))),
    admin_audit: [...snapshot.admin_audit].sort((a, b) => String(a.target_id).localeCompare(String(b.target_id))),
    email_outbox: [...snapshot.email_outbox].sort((a, b) => String(a.dedupe_key).localeCompare(String(b.dedupe_key))),
  }
}

/** 已接受capture期望的业务时间换为本轮可信时间，不改变原始种子创建时间。 */
function expectedRemoveBusiness(before: RecoverySnapshot, operation: MediaCleanupOperationRow): RecoverySnapshot {
  const captured = expectedPrepareCapture(before, operation, prepareDigest)
  return { ...captured,
    users: captured.users.map(u => u.id === 'owner' ? { ...u, credits: 20 } : u),
    credit_grants: captured.credit_grants.map(g => g.user_id === 'owner' ? { ...g, remaining: 20 } : g),
    credit_ledger: [...captured.credit_ledger, { id: expect.any(String), user_id: 'owner', delta: 10,
      reason: 'generation_refund', ref_id: 'source', idempotency_key: 'generation_refund:source',
      note: 'content_removed', created_at: recoveryNow }],
    uploads: captured.uploads.map(u => u.id === 'upload' ? { ...u, expired_at: recoveryNow } : u),
    generations: captured.generations.map(g => g.id === 'source'
      ? { ...g, removed_at: recoveryNow, updated_at: recoveryNow, status: 'failed', refunded: 1,
        error_code: 'content_removed', error_message: 'Removed after a takedown request', completed_at: recoveryNow,
        output_r2_key: null, share_poster_key: null }
      : g.id === 'finished' ? { ...g, removed_at: recoveryNow, updated_at: recoveryNow,
        output_r2_key: null, share_poster_key: null } : g),
    blocked_media: captured.blocked_media.map(b => b.takedown_id === operation.report_id ? { ...b, created_at: recoveryNow } : b),
  }
}

/** 完整邮件行来自稳定业务输入，随机ID仅放宽该字段；本合同只伪Date固定可信投递时间。 */
function expectedEmail(reportId: string, outcome: 'removed' | 'rejected', owner = false) {
  const template = owner ? 'content_removed' : 'takedown_resolved'
  const params = owner ? { reportId, videos: 2 } : { reportId, outcome }
  const rendered = owner
    ? renderEmail('content_removed', { reportId, videos: 2 }, { siteUrl: 'https://fixture.example', locale: 'en' })
    : renderEmail('takedown_resolved', { reportId, outcome }, { siteUrl: 'https://fixture.example', locale: 'en' })
  return { id: expect.any(String), dedupe_key: owner ? `content_removed:${reportId}:owner` : `takedown_resolved:${reportId}`,
    template, to_email: owner ? 'owner@example.com' : 'reporter@example.com', user_id: owner ? 'owner' : null,
    locale: 'en', params: JSON.stringify(params), subject: rendered.subject, status: 'sent', attempts: 1,
    next_attempt_at: '2035-01-05T00:15:00.000Z', provider_message_id: 'effects-provider', last_error: null,
    created_at: recoveryNow, sent_at: recoveryNow, delivery_claim: null }
}

/** 从已知冻结操作推导完整完成、审计及通知允许变化；缺报告仍保留作者邮件。 */
export function expectedRecoveryCompleted(before: RecoverySnapshot, operation: MediaCleanupOperationRow,
  options: { attempt?: boolean; auditId?: unknown } = {}): RecoverySnapshot {
  const remove = operation.action === 'remove'
  const reportId = operation.report_id!
  const base = remove ? expectedRemoveBusiness(before, operation) : before
  const completed = { ...operation, status: 'completed', completed_at: recoveryNow,
    last_attempt_at: options.attempt === false ? operation.last_attempt_at : recoveryNow,
    ...(remove ? { sha256: prepareDigest, prepared_at: recoveryNow } : {}) }
  const reportExists = before.takedown_requests.some(r => r.id === reportId)
  const detail = { generationId: operation.source_id, note: operation.resolution_note ?? '',
    ...(remove ? { generations: 2, uploads: 1, blocked: true } : {}) }
  return { ...base,
    media_cleanup_operations: base.media_cleanup_operations.map(o => o.id === operation.id ? completed : o),
    takedown_requests: base.takedown_requests.map(r => r.id === reportId ? { ...r,
      status: remove ? 'removed' : 'rejected', generation_id: operation.source_id,
      resolved_by: operation.admin_id, resolution_note: operation.resolution_note, resolved_at: recoveryNow } : r),
    admin_audit: [...base.admin_audit, { id: options.auditId ?? expect.stringMatching(/^aud_/),
      admin_user_id: operation.admin_id, action: remove ? 'takedown.removed' : 'takedown.rejected',
      target_type: 'takedown', target_id: reportId, detail: JSON.stringify(detail), created_at: recoveryNow }],
    email_outbox: [...base.email_outbox, ...(remove ? [expectedEmail(reportId, 'removed', true)] : []),
      ...(reportExists ? [expectedEmail(reportId, remove ? 'removed' : 'rejected')] : [])],
  }
}

/** 每个场景在同一物理库运行，finally恢复真实Date并关闭全部连接。 */
async function usingRecovery(backend: BusinessBackend, options: Parameters<typeof setupTakedownRecoveryFixture>[1],
  run: (f: RecoveryFixture) => Promise<void>) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(recoveryNow)
  const f = await setupTakedownRecoveryFixture(backend, options)
  try { await run(f) } finally { await f.h.close(); vi.useRealTimers() }
}

/** 合同暂未注册；后继真实runner与可执行noop注册后才形成业务红绿。 */
export function registerTakedownRecoveryActionContract(backend: BusinessBackend, factory: RecoveryFactory) {
  describe(`${backend} 下架恢复动作与持久公平`, () => {
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

    it('空批只扫描一次，固定可信now减五分钟及limit20，零业务效果', async () => {
      await usingRecovery(backend, { reserveRemove: false, rejectCount: 0 }, async f => {
        const observed = observeRecoveryStore(f)
        expect(await factory(observed.deps)({ now: recoveryNow })).toBeUndefined()
        expect(observed.scans).toEqual([{ eligibleBefore: recoveryEligibleBefore, limit: 20 }])
        expect(observed.claims).toEqual([])
        expect(await f.snapshot()).toEqual(f.before)
        expect(f.calls).toEqual({ audit: 0, query: 0, enqueue: 0 })
        expect(f.bucket.deletes).toEqual([])
      })
    })

    it('候选扫描后另一真实认领已提交，本轮claim-null不执行或补效果', async () => {
      await usingRecovery(backend, { reserveRemove: false, rejectCount: 1 }, async f => {
        const operation = recoveryReject(0)
        const observed = observeRecoveryStore(f)
        observed.deps.store.dueIds = async command => {
          const ids = await f.store.dueIds(command)
          expect(await f.store.claimAttempt({ id: operation.id, now: recoveryNow, eligibleBefore: recoveryEligibleBefore }))
            .toEqual({ ...operation, last_attempt_at: recoveryNow })
          return ids
        }
        await factory(observed.deps)({ now: recoveryNow })
        expect(observed.results).toEqual([null])
        expect(observed.claims).toEqual([{ id: operation.id, now: recoveryNow, eligibleBefore: recoveryEligibleBefore }])
        expect(await f.snapshot()).toEqual({ ...f.before,
          media_cleanup_operations: f.before.media_cleanup_operations.map(o => o.id === operation.id
            ? { ...operation, last_attempt_at: recoveryNow } : o) })
        expect(f.events).toEqual([])
        expect(f.bucket.gets).toEqual([])
        expect(f.bucket.deletes).toEqual([])
      })
    })

    it('一轮真实remove及两reject完整提交，退款三账、隔离全集和审计通知逐项对应', async () => {
      await usingRecovery(backend, {}, async f => {
        const observed = observeRecoveryStore(f)
        await factory(observed.deps)({ now: recoveryNow })
        expect(observed.scans).toEqual([{ eligibleBefore: recoveryEligibleBefore, limit: 20 }])
        expect(observed.claims).toEqual([recoveryReject(0), recoveryReject(1), recoveryRemove(f)].map(o =>
          ({ id: o.id, now: recoveryNow, eligibleBefore: recoveryEligibleBefore })))
        let expected = expectedRecoveryCompleted(f.before, recoveryReject(0))
        expected = expectedRecoveryCompleted(expected, recoveryReject(1))
        expected = expectedRecoveryCompleted(expected, recoveryRemove(f))
        expect(orderedRecovery(await f.snapshot())).toEqual(orderedRecovery(expected))
        expect(await f.h.read({ userId: 'owner', orderId: 'order', generationId: 'source' }))
          .toEqual({ balance: 20, ledger: 20, grants: 20, order: 'pending', generation: 'failed' })
        expect(f.bucket.present).toEqual(new Set(['uploads/isolated', 'outputs/isolated', 'posters/isolated']))
        expect(f.bucket.gets).toEqual(['uploads/frozen'])
        expect(new Set(f.bucket.deleted)).toEqual(new Set(['uploads/frozen', 'outputs/final', 'outputs/poster']))
        expect(f.send).toHaveBeenCalledTimes(4)
      })
    })

    for (const action of ['remove', 'reject'] as const) it(`${action}缺历史报告仍沿冻结身份完成，不预查当前举报或管理员`, async () => {
      await usingRecovery(backend, { reserveRemove: action === 'remove', rejectCount: action === 'reject' ? 1 : 0 }, async f => {
        const operation = action === 'remove' ? recoveryRemove(f) : recoveryReject(0)
        await f.removeReportHistory(operation.report_id!)
        const before = await f.snapshot()
        await factory(f.runnerDependencies)({ now: recoveryNow })
        expect(orderedRecovery(await f.snapshot()))
          .toEqual(orderedRecovery(expectedRecoveryCompleted(before, operation)))
        expect(f.send).toHaveBeenCalledTimes(action === 'remove' ? 1 : 0)
      })
    })

    it('当前报告来源改指隔离成片不重定向冻结source、actor及note', async () => {
      await usingRecovery(backend, { rejectCount: 0 }, async f => {
        await f.h.database.execute("UPDATE takedown_requests SET generation_id='isolated' WHERE id='resolution'")
        const before = await f.snapshot()
        await factory(f.runnerDependencies)({ now: recoveryNow })
        expect(orderedRecovery(await f.snapshot()))
          .toEqual(orderedRecovery(expectedRecoveryCompleted(before, recoveryRemove(f))))
        expect(f.bucket.present).toEqual(new Set(['uploads/isolated', 'outputs/isolated', 'posters/isolated']))
      })
    })

    it('首20坏计划持久推进后仍拒绝本批；同now后轮公平完成剩余3条且不补重复效果', async () => {
      await usingRecovery(backend, { reserveRemove: false, rejectCount: 23 }, async f => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
        for (let index = 0; index < 20; index++) await f.damageIdentity(recoveryReject(index).id, 'admin_id')
        const before = await f.snapshot(), observed = observeRecoveryStore(f)
        const firstError = await factory(observed.deps)({ now: recoveryNow }).catch(error => error)
        expect(firstError).toBeInstanceOf(AggregateError)
        expect(firstError.errors).toHaveLength(20)
        for (let index = 0; index < 20; index++) {
          expect(firstError.errors[index]).toBeInstanceOf(Error)
          expect(firstError.errors[index].message).toContain(recoveryReject(index).id)
        }
        const firstExpected: RecoverySnapshot = { ...before,
          media_cleanup_operations: before.media_cleanup_operations.map(o =>
            Array.from({ length: 20 }, (_, n) => recoveryReject(n).id).includes(String(o.id))
              ? { ...o, last_attempt_at: recoveryNow } : o) }
        expect(await f.snapshot()).toEqual(firstExpected)
        expect(observed.scans).toHaveLength(1)
        expect(observed.claims.map(c => c.id)).toEqual(Array.from({ length: 20 }, (_, n) => recoveryReject(n).id))
        expect(f.calls).toEqual({ audit: 0, query: 0, enqueue: 0 })
        // 固定同now，原prepare及刚尝试的坏计划均仍冷却，不误执行隔离计划。
        await factory(f.runnerDependencies)({ now: recoveryNow })
        let expected = firstExpected
        for (let index = 20; index < 23; index++) expected = expectedRecoveryCompleted(expected, recoveryReject(index))
        expect(orderedRecovery(await f.snapshot())).toEqual(orderedRecovery(expected))
        expect(f.send).toHaveBeenCalledTimes(3)
        const completed = await f.snapshot()
        await factory(f.runnerDependencies)({ now: recoveryNow })
        expect(await f.snapshot()).toEqual(completed)
        expect(f.send).toHaveBeenCalledTimes(3)
        expect(f.bucket.deletes).toEqual([])
      })
    })

    it('实际get门外另一决议及effects完成，本轮existing保持赢家提交且零重复效果', async () => {
      await usingRecovery(backend, { rejectCount: 0 }, async f => {
        const gate = f.bucket.pauseGet()
        let pending: Promise<void> | undefined
        try {
          pending = factory(f.runnerDependencies)({ now: recoveryNow })
          await Promise.race([gate.reached, pending.then(() => { throw new Error('Runner missed get boundary') })])
          const result = await resolveTakedown(f.dependencies, f.commandFor(recoveryRemove(f)))
          expect(result.kind).toBe('completed')
          await applyTakedownResolutionEffects(f.deps, result, { auditId: 'aud_external', now: recoveryNow })
          const expected = expectedRecoveryCompleted(f.before, recoveryRemove(f), { auditId: 'aud_external' })
          expect(orderedRecovery(await f.snapshot())).toEqual(orderedRecovery(expected))
          const committed = await f.snapshot(), events = [...f.events]
          gate.release()
          await pending
          expect(await f.snapshot()).toEqual(committed)
          expect(f.events).toEqual(events)
          expect(f.calls.audit).toBe(1)
          expect(f.send).toHaveBeenCalledTimes(2)
          expect(f.bucket.gets).toEqual(['uploads/frozen', 'uploads/frozen'])
          expect(f.bucket.present).toEqual(new Set(['uploads/isolated', 'outputs/isolated', 'posters/isolated']))
        } finally { gate.release(); await pending?.catch(() => {}) }
      })
    })
  })
}
