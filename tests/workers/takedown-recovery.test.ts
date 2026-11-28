import { describe, expect, it } from 'vitest'
import { scheduledGcState, waitScheduledGcState } from './scheduled-gc-state'
import { setupTakedownRuntimeFixture, runtimeSessionId } from './takedown-runtime-fixture'
import { seedTakedownRecovery, recoveryIds as id, recoveryKeys as keys,
  recoveryNotes, recoveryDigest } from './takedown-recovery-seed'

type Seed = Awaited<ReturnType<typeof seedTakedownRecovery>>
type Snapshot = Awaited<ReturnType<Seed['snapshot']>>
const timestamp = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)

/** waitUntil某项先拒绝时SDK可先返回；只等待明确的完成/副作用条件，超时仍由业务断言失败。 */
async function settled(seed: Seed, missing: boolean) {
  const deadline = Date.now() + 8000
  let state = await seed.snapshot()
  const ready = () => state.media_cleanup_operations.every(row => row.status === 'completed')
    && state.admin_audit.length === 2 && state.email_outbox.length === (missing ? 2 : 3)
  while (!ready() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50))
    state = await seed.snapshot()
  }
  return state
}

/** 排序只用稳定业务身份，随机行ID不能改变完整行断言的顺序。 */
function normalized(state: Snapshot) {
  return { ...state,
    credit_ledger: [...state.credit_ledger].sort((a, b) => String(a.idempotency_key).localeCompare(String(b.idempotency_key))),
    admin_audit: [...state.admin_audit].sort((a, b) => String(a.target_id).localeCompare(String(b.target_id))),
    email_outbox: [...state.email_outbox].sort((a, b) => String(a.dedupe_key).localeCompare(String(b.dedupe_key))),
    media_cleanup_targets: [...state.media_cleanup_targets].sort((a, b) =>
      `${a.kind}:${a.target_id}`.localeCompare(`${b.kind}:${b.target_id}`)),
  }
}

/** 未配置邮件必须真实入skipped箱；独立稳定事件键、责任人及内容不能从actual推导。 */
function email(reportId: string, owner = false) {
  return {
    id: expect.stringMatching(/^eml_/), dedupe_key: owner ? `content_removed:${reportId}:${id.owner}` : `takedown_resolved:${reportId}`,
    template: owner ? 'content_removed' : 'takedown_resolved',
    to_email: owner ? 'runtime-owner@example.test' : 'runtime-reporter@example.test',
    user_id: owner ? id.owner : null, locale: 'en',
    params: JSON.stringify(owner ? { reportId, videos: 2 } : { reportId, outcome: reportId === id.remove ? 'removed' : 'rejected' }),
    subject: null, status: 'skipped', attempts: 0, next_attempt_at: timestamp,
    provider_message_id: null, last_error: 'email_not_configured', created_at: timestamp,
    sent_at: null, delivery_claim: null,
  }
}

/** 全十七表的唯一允许变化；时钟只使用当前窗口及轮内一致性，不放宽业务身份或结果。 */
function expectedCompleted(before: Snapshot, missing: boolean) {
  const common = { operation_id: `report:${id.remove}`, user_id: id.owner, captured_live: 1 }
  return normalized({ ...before,
    media_gc_state: scheduledGcState(1),
    users: before.users.map(row => row.id === id.owner ? { ...row, credits: 20 } : row),
    credit_grants: before.credit_grants.map(row => row.user_id === id.owner ? { ...row, remaining: 20 } : row),
    credit_ledger: [...before.credit_ledger, { id: expect.stringMatching(/^led_/), user_id: id.owner,
      delta: 10, reason: 'generation_refund', ref_id: id.source, idempotency_key: `generation_refund:${id.source}`,
      note: 'content_removed', created_at: timestamp }],
    uploads: before.uploads.map(row => row.id === id.upload ? { ...row, expired_at: timestamp } : row),
    generations: before.generations.map(row => row.id === id.isolated ? row : {
      ...row, removed_at: timestamp, updated_at: timestamp, output_r2_key: null, share_poster_key: null,
      ...(row.id === id.source ? { status: 'failed', refunded: 1, completed_at: timestamp,
        error_code: 'content_removed', error_message: 'Removed after a takedown request' } : {}),
    }),
    blocked_media: [{ sha256: recoveryDigest, takedown_id: id.remove, created_at: timestamp }],
    media_cleanup_operations: before.media_cleanup_operations.map(row => ({ ...row,
      status: 'completed', completed_at: timestamp, last_attempt_at: timestamp,
      ...(row.action === 'remove' ? { sha256: recoveryDigest, prepared_at: timestamp } : {}),
    })),
    takedown_requests: before.takedown_requests.map(row => ({ ...row,
      status: row.id === id.remove ? 'removed' : 'rejected', resolved_at: timestamp,
      resolved_by: id.admin, resolution_note: row.id === id.remove ? recoveryNotes.remove : recoveryNotes.reject,
      generation_id: row.id === id.remove ? id.source : null,
    })),
    media_cleanup_targets: [
      { ...common, kind: 'generation', target_id: id.finished, r2_key: keys.output,
        poster_key: keys.poster, refund_required: 0, notify_owner: 1 },
      { ...common, kind: 'generation', target_id: id.source, r2_key: null,
        poster_key: null, refund_required: 1, notify_owner: 1 },
      { ...common, kind: 'upload', target_id: id.upload, r2_key: keys.upload,
        poster_key: null, refund_required: 0, notify_owner: 0 },
    ],
    admin_audit: (['remove', 'reject'] as const).map(action => ({
      id: expect.stringMatching(/^aud_/), admin_user_id: id.admin,
      action: `takedown.${action === 'remove' ? 'removed' : 'rejected'}`, target_type: 'takedown',
      target_id: id[action], created_at: timestamp,
      detail: JSON.stringify({ generationId: action === 'remove' ? id.source : null, note: recoveryNotes[action],
        ...(action === 'remove' ? { generations: 2, uploads: 1, blocked: true } : {}) }),
    })),
    email_outbox: [email(id.remove, true), ...(!missing ? [email(id.remove)] : []), email(id.reject)],
  })
}

/** 检查可信本机时间窗口及固定整轮now；从actual读取时间只用于一致性核验。 */
function assertClock(state: Snapshot, started: number, ended: number) {
  const attempt = state.media_cleanup_operations[0].last_attempt_at
  for (const operation of state.media_cleanup_operations) {
    expect(operation.last_attempt_at).toBe(attempt)
    expect(operation.completed_at).toBe(attempt)
    if (operation.action === 'remove') expect(operation.prepared_at).toBe(attempt)
  }
  for (const row of [...state.admin_audit, ...state.blocked_media]) expect(row.created_at).toBe(attempt)
  expect(state.credit_ledger.find(row => row.reason === 'generation_refund')?.created_at).toBe(attempt)
  for (const row of state.generations.filter(row => row.id !== id.isolated)) {
    expect(row.removed_at).toBe(attempt)
    expect(row.updated_at).toBe(attempt)
  }
  expect(state.uploads.find(row => row.id === id.upload)?.expired_at).toBe(attempt)
  for (const row of state.takedown_requests) expect(row.resolved_at).toBe(attempt)
  for (const value of [attempt, ...state.email_outbox.flatMap(row => [row.created_at, row.next_attempt_at])]) {
    expect(Date.parse(String(value))).toBeGreaterThanOrEqual(started)
    expect(Date.parse(String(value))).toBeLessThanOrEqual(ended)
  }
}

/** 实际对象状态覆盖所有目标、隔离键与当日备份，不能只看逻辑下架字段。 */
async function assertPhysical(env: Env, backupKey: string) {
  for (const [name, key] of Object.entries(keys)) {
    const object = await env.MEDIA.get(key)
    if (['upload', 'output', 'poster'].includes(name)) expect(object).toBeNull()
    else expect(await object?.text()).toBe(name)
  }
  expect(await (await env.MEDIA.get(backupKey))?.text()).toBe('runtime-existing-backup-marker')
}

describe('真实built默认Workers第五独立waitUntil恢复', () => {
  for (const mode of ['normal', 'maintenance_failure', 'missing_report'] as const) it(mode, async () => {
    const f = await setupTakedownRuntimeFixture()
    try {
      const seed = await seedTakedownRecovery(f.env)
      const failure = mode === 'maintenance_failure', missing = mode === 'missing_report'
      if (failure) await f.seedExpiredSession(true)
      // 当前报告被重定向不能改冻结source；缺报告则只删除真实历史行。
      await f.env.DB.prepare('UPDATE takedown_requests SET generation_id=? WHERE id=?').bind(id.isolated, id.remove).run()
      if (missing) await seed.removeReportHistory()
      const before = await seed.snapshot(), started = Date.now()
      f.harness.clearLogs()
      const result = await f.scheduled()
      await waitScheduledGcState(f.env.DB, 1)
      const immediate = await seed.snapshot()
      const state = await settled(seed, missing)
      const ended = Date.now()
      process.stdout.write(`workers-recovery-observation ${JSON.stringify({ mode, outcome: result.outcome,
        immediateStatuses: immediate.media_cleanup_operations.map(row => row.status),
        errors: f.harness.getLogs().filter(log => log.message.includes('runtime maintenance probe')) })}\n`)
      expect(result.outcome).toBe(failure ? 'exception' : 'ok')
      expect(await f.session()).toEqual(failure ? { id: runtimeSessionId } : null)
      expect(normalized(state)).toEqual(expectedCompleted(before, missing))
      assertClock(state, started, ended)
      await assertPhysical(f.env, f.todayBackupKey)
      const replay = await f.scheduled()
      expect(replay.outcome).toBe(failure ? 'exception' : 'ok')
      await waitScheduledGcState(f.env.DB, 2)
      // 完成计划已经不在due集合；每张业务表和原副作用行完全不变。
      expect(await seed.snapshot()).toEqual({ ...state, media_gc_state: scheduledGcState(2) })
      expect(await f.session()).toEqual(failure ? { id: runtimeSessionId } : null)
      await assertPhysical(f.env, f.todayBackupKey)
    } finally { await f.close() }
  })
})
