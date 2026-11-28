import { describe, expect, it } from 'vitest'
import { scheduledGcState, waitScheduledGcState } from './scheduled-gc-state'
import { createD1MediaRetentionOutputStore } from '../../src/server/platform/database/d1-media-retention-output-store'
import { createD1GenerationAccessStore } from '../../src/server/platform/database/generation-access-store'
import { setupTakedownRuntimeFixture } from './takedown-runtime-fixture'
import { seedRetentionInheritance, inheritanceIds as id, inheritanceKeys as keys, inheritanceNote } from './retention-inheritance-seed'
import { recoveryDigest } from './takedown-recovery-seed'

type Seed = Awaited<ReturnType<typeof seedRetentionInheritance>>
type Snapshot = Seed['before']
const timestamp = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
const sharedAt = '2035-02-11T12:00:00.000Z'
const command = { generationId: id.source, eligibleBefore: '2035-01-11T00:00:00.000Z', now: '2035-02-12T00:00:00.000Z' }
const shareId = 'runtime-output-inheritance-share'

/** 稳定业务身份排序；随机effects编号只由格式断言，不从actual回填期望。 */
function normalized(state: Snapshot) {
  return Object.fromEntries(Object.entries(state).map(([table, rows]) => [table, [...rows].sort((a, b) =>
    `${a.dedupe_key ?? a.id ?? a.operation_id}:${a.kind}:${a.target_id}`
      .localeCompare(`${b.dedupe_key ?? b.id ?? b.operation_id}:${b.kind}:${b.target_id}`))]))
}

/** 只冻结完整字面Aoutput责任；不是默认Cron认领或A物理执行完成。 */
function outputPlan(known: boolean) {
  const operation = { id: `retention_output:${id.source}`, kind: 'retention_output', status: 'prepared',
    created_at: command.now, prepared_at: command.now, completed_at: null, last_attempt_at: null,
    source_id: id.source, source_user_id: id.owner, source_r2_key: keys.output,
    source_upload_id: id.upload, source_sha256: known ? recoveryDigest : null,
    source_upload_expired_at: null, sha256: null, report_id: null, action: null, admin_id: null, resolution_note: null }
  const targets = [{ operation_id: operation.id, kind: 'generation', target_id: id.source, user_id: id.owner,
    r2_key: keys.output, poster_key: keys.poster, refund_required: 0, notify_owner: 0, captured_live: 1 }]
  return { operation, targets }
}

/** 实际分享/认领后只清当前双键，独立期望保expiry/share及两个A完整计划。 */
async function prepare(env: Env, seed: Seed, known: boolean): Promise<Snapshot> {
  expect(await createD1GenerationAccessStore(env.DB).saveShare({ generationId: id.source,
    userId: id.owner, shareId, posterKey: keys.poster, now: sharedAt })).toBe(true)
  const shared: Snapshot = { ...seed.before, generations: seed.before.generations.map(row => row.id === id.source
    ? { ...row, share_id: shareId, shared_at: sharedAt, updated_at: sharedAt } : row) }
  expect(normalized(await seed.snapshot())).toEqual(normalized(shared))
  const plan = outputPlan(known)
  expect(await createD1MediaRetentionOutputStore(env.DB).claimOutput(command)).toEqual({ kind: 'prepared', ...plan })
  const claimed: Snapshot = { ...shared,
    generations: shared.generations.map(row => row.id === id.source ? { ...row, expired_at: command.now, updated_at: command.now } : row),
    media_cleanup_operations: [...shared.media_cleanup_operations, plan.operation],
    media_cleanup_targets: [...shared.media_cleanup_targets, ...plan.targets] }
  expect(normalized(await seed.snapshot())).toEqual(normalized(claimed))
  // 明确历史指针丢失；不得修改金融、expired或用伪capture返回冒充持久责任。
  await env.DB.prepare('UPDATE generations SET output_r2_key=NULL,share_poster_key=NULL WHERE id=?').bind(id.source).run()
  const before: Snapshot = { ...claimed, generations: claimed.generations.map(row => row.id === id.source
    ? { ...row, output_r2_key: null, share_poster_key: null } : row) }
  expect(normalized(await seed.snapshot())).toEqual(normalized(before))
  return before
}

/** B当前output=NULL，沿原CASE不通知作者；未配置邮件仅真实reporter责任skipped。 */
function reporterEmail() {
  return { id: expect.stringMatching(/^eml_/), dedupe_key: `takedown_resolved:${id.report}`,
    template: 'takedown_resolved', to_email: 'inherit-reporter@example.test', user_id: null, locale: 'en',
    params: JSON.stringify({ reportId: id.report, outcome: 'removed' }), subject: null, status: 'skipped', attempts: 0,
    next_attempt_at: timestamp, provider_message_id: null, last_error: 'email_not_configured', created_at: timestamp,
    sent_at: null, delivery_claim: null }
}

/** 全17表允许B推进/effects与两A恢复完成；旧expiry/share、完整冻结目标和财务保持。 */
function expected(seed: Seed, before: Snapshot, known: boolean): Snapshot {
  return { ...before,
    media_gc_state: scheduledGcState(1),
    media_cleanup_operations: before.media_cleanup_operations.map(row => row.id === seed.operation.id
      ? { ...row, status: 'completed', prepared_at: timestamp, completed_at: timestamp, last_attempt_at: timestamp }
      : row.id === `retention_upload:${id.upload}` || row.id === `retention_output:${id.source}`
        ? { ...row, status: 'completed', completed_at: timestamp, last_attempt_at: timestamp } : row),
    media_cleanup_targets: [...before.media_cleanup_targets,
      { operation_id: seed.operation.id, kind: 'generation', target_id: id.source, user_id: id.owner,
        r2_key: keys.output, poster_key: keys.poster, refund_required: 0, notify_owner: 0, captured_live: 1 },
      { operation_id: seed.operation.id, kind: 'upload', target_id: id.upload, user_id: id.owner,
        r2_key: keys.upload, poster_key: null, refund_required: 0, notify_owner: 0, captured_live: 0 }],
    generations: before.generations.map(row => row.id === id.source ? { ...row, removed_at: timestamp, updated_at: timestamp } : row),
    blocked_media: known ? [{ sha256: recoveryDigest, takedown_id: id.report, created_at: timestamp }] : [],
    takedown_requests: before.takedown_requests.map(row => ({ ...row, status: 'removed', generation_id: id.source,
      resolved_by: id.admin, resolution_note: inheritanceNote, resolved_at: timestamp })),
    admin_audit: [{ id: expect.stringMatching(/^aud_/), admin_user_id: id.admin, action: 'takedown.removed',
      target_type: 'takedown', target_id: id.report, created_at: timestamp,
      detail: JSON.stringify({ generationId: id.source, note: inheritanceNote, generations: 1, uploads: 0, blocked: known }) }],
    email_outbox: [reporterEmail()] }
}

/** 以持久终态及唯一effects为完成证据；计时只提供失败上限。 */
async function settled(seed: Seed) {
  const deadline = Date.now() + 8000
  let state = await seed.snapshot()
  const ready = () => state.media_cleanup_operations.find(row => row.id === seed.operation.id)?.status === 'completed'
    && [`retention_upload:${id.upload}`, `retention_output:${id.source}`].every(operationId =>
      state.media_cleanup_operations.find(row => row.id === operationId)?.status === 'completed')
    && state.admin_audit.length === 1 && state.email_outbox.length === 1
  while (!ready() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50))
    state = await seed.snapshot()
  }
  return state
}

/** 真实R2全目标删除，三份隔离body及当日备份保持，不能用数据库NULL替代。 */
async function physical(env: Env, backupKey: string, removed: boolean) {
  for (const [name, key] of Object.entries(keys)) {
    const object = await env.MEDIA.get(key)
    if (removed && ['upload', 'output', 'poster'].includes(name)) expect(object).toBeNull()
    else expect(await object?.text()).toBe(name === 'upload' ? 'abc' : name)
  }
  expect(await (await env.MEDIA.get(backupKey))?.text()).toBe('runtime-existing-backup-marker')
}

/** B与retention独立维护各持可信时钟；A保留原prepared时间，完成与attempt沿当前窗口。 */
function clock(state: Snapshot, started: number, ended: number) {
  const operation = state.media_cleanup_operations.find(row => row.id === `report:${id.report}`)!
  const now = operation.last_attempt_at
  expect(operation.prepared_at).toBe(now)
  expect(operation.completed_at).toBe(now)
  for (const row of [...state.admin_audit, ...state.blocked_media]) expect(row.created_at).toBe(now)
  const source = state.generations.find(row => row.id === id.source)!
  expect(source.removed_at).toBe(now)
  const output = state.media_cleanup_operations.find(row => row.id === `retention_output:${id.source}`)!
  const upload = state.media_cleanup_operations.find(row => row.id === `retention_upload:${id.upload}`)!
  for (const retained of [output, upload]) expect(retained.completed_at).toBe(retained.last_attempt_at)
  expect(output.last_attempt_at).toBe(upload.last_attempt_at)
  // 两路真实收尾都可清键/更新时间，最终值必须来自其中一条可信命令，而非任意timestamp。
  expect([now, output.last_attempt_at]).toContain(source.updated_at)
  expect(state.takedown_requests[0].resolved_at).toBe(now)
  for (const value of [now, output.last_attempt_at, upload.last_attempt_at, ...state.email_outbox.flatMap(row => [row.created_at, row.next_attempt_at])]) {
    expect(Date.parse(String(value))).toBeGreaterThanOrEqual(started)
    expect(Date.parse(String(value))).toBeLessThanOrEqual(ended)
  }
}

describe('真实built默认scheduled恢复成片双键并删除真实R2', () => {
  for (const known of [false, true]) it(`knownHash=${known}完整A/B终态与重放零写`, async () => {
    const f = await setupTakedownRuntimeFixture()
    try {
      const seed = await seedRetentionInheritance(f.env, known)
      const before = await prepare(f.env, seed, known)
      expect(Object.keys(before)).toHaveLength(17)
      await physical(f.env, f.todayBackupKey, false)
      const started = Date.now()
      expect((await f.scheduled()).outcome).toBe('ok')
      await waitScheduledGcState(f.env.DB, 1)
      const state = await settled(seed), ended = Date.now()
      expect(normalized(state)).toEqual(normalized(expected(seed, before, known)))
      clock(state, started, ended)
      expect(state.users).toHaveLength(2)
      for (const user of state.users) {
        expect(user.credits).toBe(10)
        expect(state.credit_ledger.filter(row => row.user_id === user.id).reduce((sum, row) => sum + Number(row.delta), 0)).toBe(10)
        expect(state.credit_grants.filter(row => row.user_id === user.id).reduce((sum, row) => sum + Number(row.remaining), 0)).toBe(10)
      }
      await physical(f.env, f.todayBackupKey, true)
      expect((await f.scheduled()).outcome).toBe('ok')
      await waitScheduledGcState(f.env.DB, 2)
      expect(await seed.snapshot()).toEqual({ ...state, media_gc_state: scheduledGcState(2) })
      await physical(f.env, f.todayBackupKey, true)
    } finally { await f.close() }
  })
})
