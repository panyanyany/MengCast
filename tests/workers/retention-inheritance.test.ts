import { describe, expect, it } from 'vitest'
import { scheduledGcState, waitScheduledGcState } from './scheduled-gc-state'
import { setupTakedownRuntimeFixture } from './takedown-runtime-fixture'
import { seedRetentionInheritance, inheritanceIds as id, inheritanceKeys as keys, inheritanceNote } from './retention-inheritance-seed'

type Seed = Awaited<ReturnType<typeof seedRetentionInheritance>>
type Snapshot = Awaited<ReturnType<Seed['snapshot']>>
const timestamp = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)

/** 排序仅用稳定业务身份；不从实际结果回填业务期望。 */
function normalized(state: Snapshot) {
  return Object.fromEntries(Object.entries(state).map(([table, rows]) => [table, [...rows].sort((a, b) =>
    `${a.dedupe_key ?? a.id ?? a.operation_id}:${a.kind}:${a.target_id}`
      .localeCompare(`${b.dedupe_key ?? b.id ?? b.operation_id}:${b.kind}:${b.target_id}`))]))
}

/** A恢复、B决议及唯一审计/双邮件全部完成才算后台完成；时限到后严格断言失败。 */
async function settled(seed: Seed) {
  const deadline = Date.now() + 8000
  let state = await seed.snapshot()
  const ready = () => state.media_cleanup_operations.find(row => row.id === seed.operation.id)?.status === 'completed'
    && state.media_cleanup_operations.find(row => row.id === `retention_upload:${id.upload}`)?.status === 'completed'
    && state.admin_audit.length === 1 && state.email_outbox.length === 2
  while (!ready() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50))
    state = await seed.snapshot()
  }
  return state
}

/** 未配置邮件仍保留稳定责任及地址，真实outbox标为skipped且不发信。 */
function email(owner: boolean) {
  return { id: expect.stringMatching(/^eml_/),
    dedupe_key: owner ? `content_removed:${id.report}:${id.owner}` : `takedown_resolved:${id.report}`,
    template: owner ? 'content_removed' : 'takedown_resolved',
    to_email: owner ? 'inherit-owner@example.test' : 'inherit-reporter@example.test',
    user_id: owner ? id.owner : null, locale: 'en',
    params: JSON.stringify(owner ? { reportId: id.report, videos: 1 } : { reportId: id.report, outcome: 'removed' }),
    subject: null, status: 'skipped', attempts: 0, next_attempt_at: timestamp, provider_message_id: null,
    last_error: 'email_not_configured', created_at: timestamp, sent_at: null, delivery_claim: null }
}

/** 全十七表允许B捕获/执行及effects和A恢复完成；A冻结身份/目标、所有财务及隔离行保持。 */
function expected(seed: Seed, known: boolean): Snapshot {
  const before = seed.before
  return { ...before,
    media_gc_state: scheduledGcState(1),
    media_cleanup_operations: before.media_cleanup_operations.map(row => row.id === seed.operation.id
      ? { ...row, status: 'completed', prepared_at: timestamp, completed_at: timestamp, last_attempt_at: timestamp }
      : row.id === `retention_upload:${id.upload}`
        ? { ...row, status: 'completed', completed_at: timestamp, last_attempt_at: timestamp } : row),
    media_cleanup_targets: [...before.media_cleanup_targets,
      { operation_id: seed.operation.id, kind: 'generation', target_id: id.source, user_id: id.owner,
        r2_key: keys.output, poster_key: keys.poster, refund_required: 0, notify_owner: 1, captured_live: 1 },
      { operation_id: seed.operation.id, kind: 'upload', target_id: id.upload, user_id: id.owner,
        r2_key: keys.upload, poster_key: null, refund_required: 0, notify_owner: 0, captured_live: 0 }],
    generations: before.generations.map(row => row.id === id.source
      ? { ...row, removed_at: timestamp, updated_at: timestamp, output_r2_key: null, share_poster_key: null } : row),
    blocked_media: known ? [{ sha256: seed.hash, takedown_id: id.report, created_at: timestamp }] : [],
    takedown_requests: before.takedown_requests.map(row => ({ ...row, status: 'removed', generation_id: id.source,
      resolved_by: id.admin, resolution_note: inheritanceNote, resolved_at: timestamp })),
    admin_audit: [{ id: expect.stringMatching(/^aud_/), admin_user_id: id.admin, action: 'takedown.removed',
      target_type: 'takedown', target_id: id.report, created_at: timestamp,
      detail: JSON.stringify({ generationId: id.source, note: inheritanceNote, generations: 1, uploads: 0, blocked: known }) }],
    email_outbox: [email(true), email(false)],
  }
}

/** 真实R2目标必须消失，非目标body与当日备份保持，不能只核数据库字段。 */
async function physical(env: Env, backupKey: string, removed: boolean) {
  for (const [name, key] of Object.entries(keys)) {
    const object = await env.MEDIA.get(key)
    if (removed && ['upload', 'output', 'poster'].includes(name)) expect(object).toBeNull()
    else expect(await object?.text()).toBe(name === 'upload' ? 'abc' : name)
  }
  expect(await (await env.MEDIA.get(backupKey))?.text()).toBe('runtime-existing-backup-marker')
}

/** 时钟只核当前窗口与整轮一致性，业务字段仍由独立字面期望约束。 */
function clock(state: Snapshot, started: number, ended: number) {
  const operation = state.media_cleanup_operations.find(row => row.id === `report:${id.report}`)!
  const now = operation.last_attempt_at
  expect(operation.prepared_at).toBe(now)
  expect(operation.completed_at).toBe(now)
  for (const row of [...state.admin_audit, ...state.blocked_media]) expect(row.created_at).toBe(now)
  const source = state.generations.find(row => row.id === id.source)!
  expect(source.removed_at).toBe(now)
  expect(source.updated_at).toBe(now)
  expect(state.takedown_requests[0].resolved_at).toBe(now)
  const upload = state.media_cleanup_operations.find(row => row.id === `retention_upload:${id.upload}`)!
  expect(upload.completed_at).toBe(upload.last_attempt_at)
  for (const value of [now, upload.last_attempt_at, ...state.email_outbox.flatMap(row => [row.created_at, row.next_attempt_at])]) {
    expect(Date.parse(String(value))).toBeGreaterThanOrEqual(started)
    expect(Date.parse(String(value))).toBeLessThanOrEqual(ended)
  }
}

describe('真实built默认scheduled继承上传到期责任并执行', () => {
  for (const known of [false, true]) it(`knownHash=${known}`, async () => {
    const f = await setupTakedownRuntimeFixture()
    try {
      const seed = await seedRetentionInheritance(f.env, known)
      expect(Object.keys(seed.before)).toHaveLength(17)
      expect(normalized(await seed.snapshot())).toEqual(normalized(seed.before))
      await physical(f.env, f.todayBackupKey, false)
      const started = Date.now()
      expect((await f.scheduled()).outcome).toBe('ok')
      await waitScheduledGcState(f.env.DB, 1)
      const state = await settled(seed), ended = Date.now()
      expect(normalized(state)).toEqual(normalized(expected(seed, known)))
      clock(state, started, ended)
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
