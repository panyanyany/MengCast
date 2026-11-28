import { describe, expect, it } from 'vitest'
import { setupTakedownRuntimeFixture } from './takedown-runtime-fixture'
import { seedTakedownRecovery, recoveryIds as id, recoveryKeys as keys, recoveryNotes } from './takedown-recovery-seed'

/** 随机账务行身份只检查格式；业务余额与扣费明细来自独立固定期望。 */
async function assertSeed(env: Env, seed: Awaited<ReturnType<typeof seedTakedownRecovery>>) {
  const state = await seed.snapshot()
  expect(state.users.map(row => ({ id: row.id, credits: row.credits, locale: row.locale }))).toEqual([
    { id: id.other, credits: 0, locale: 'zh' }, { id: id.owner, credits: 10, locale: 'en' },
  ])
  const grant = expect.stringMatching(/^grt_/)
  expect(state.credit_grants).toEqual([{
    id: grant, user_id: id.owner, source: 'purchase', ref_id: null, amount: 20,
    remaining: 10, expires_at: null, created_at: seed.now,
  }])
  expect(state.credit_allocations).toEqual([{
    ledger_key: `generation:${id.source}`, grant_id: grant, amount: 10,
  }])
  // 两个随机ledger id的排序不稳定，只在断言视图中按稳定业务键排序。
  const ledger = [...state.credit_ledger].sort((a, b) => String(a.idempotency_key).localeCompare(String(b.idempotency_key)))
  expect(ledger).toEqual([
    { id: expect.stringMatching(/^led_/), user_id: id.owner, delta: -10, reason: 'generation',
      ref_id: id.source, idempotency_key: `generation:${id.source}`, note: null, created_at: seed.now },
    { id: expect.stringMatching(/^led_/), user_id: id.owner, delta: 20, reason: 'purchase',
      ref_id: null, idempotency_key: 'runtime-recovery:grant', note: null, created_at: seed.now },
  ])
  expect(state.credit_ledger.reduce((sum, row) => sum + Number(row.delta), 0)).toBe(10)
  expect(state.credit_grants.reduce((sum, row) => sum + Number(row.remaining), 0)).toBe(10)
  expect(state.uploads.map(row => ({ id: row.id, user: row.user_id, key: row.r2_key,
    hash: row.sha256, expired: row.expired_at, ready: row.write_state, created: row.created_at }))).toEqual([
    { id: id.isolatedUpload, user: id.other, key: keys.isolatedUpload, hash: 'isolated-hash', expired: null, ready: 'ready', created: seed.now },
    { id: id.upload, user: id.owner, key: keys.upload, hash: null, expired: null, ready: 'ready', created: seed.now },
  ])
  expect(state.generations.map(row => ({ id: row.id, user: row.user_id, upload: row.upload_id,
    cost: row.credits_cost, status: row.status, refunded: row.refunded, output: row.output_r2_key,
    poster: row.share_poster_key, completed: row.completed_at, created: row.created_at,
    updated: row.updated_at, removed: row.removed_at, expired: row.expired_at }))).toEqual([
    { id: id.finished, user: id.owner, upload: id.upload, cost: 0, status: 'succeeded', refunded: 0,
      output: keys.output, poster: keys.poster, completed: seed.now, created: seed.now, updated: seed.now, removed: null, expired: null },
    { id: id.isolated, user: id.other, upload: id.isolatedUpload, cost: 0, status: 'succeeded', refunded: 0,
      output: keys.isolatedOutput, poster: keys.isolatedPoster, completed: seed.now, created: seed.now, updated: seed.now, removed: null, expired: null },
    { id: id.source, user: id.owner, upload: id.upload, cost: 10, status: 'queued', refunded: 0,
      output: null, poster: null, completed: null, created: seed.now, updated: seed.now, removed: null, expired: null },
  ])
  const common = { kind: 'takedown', status: 'reserved', created_at: seed.now,
    admin_id: id.admin, source_sha256: null, source_upload_expired_at: null, sha256: null,
    prepared_at: null, completed_at: null, last_attempt_at: null }
  expect(state.media_cleanup_operations).toEqual([
    { ...common, id: `report:${id.reject}`, report_id: id.reject, action: 'reject',
      resolution_note: recoveryNotes.reject, source_id: null, source_upload_id: null, source_user_id: null, source_r2_key: null },
    { ...common, id: `report:${id.remove}`, report_id: id.remove, action: 'remove',
      resolution_note: recoveryNotes.remove, source_id: id.source, source_upload_id: id.upload,
      source_user_id: id.owner, source_r2_key: keys.upload },
  ])
  expect(state.takedown_requests.map(row => ({ id: row.id, source: row.generation_id,
    status: row.status, due: row.due_at, created: row.created_at }))).toEqual([
    { id: id.reject, source: null, status: 'open', due: seed.dueAt, created: seed.now },
    { id: id.remove, source: id.source, status: 'open', due: seed.dueAt, created: seed.now },
  ])
  for (const table of ['orders', 'sessions', 'subscriptions', 'deleted_accounts', 'media_cleanup_targets',
    'blocked_media', 'admin_audit', 'email_outbox']) expect(state[table]).toEqual([])
  expect(state.media_gc_state).toEqual([
    { prefix: 'outputs/', cursor: null, revision: 0 }, { prefix: 'uploads/', cursor: null, revision: 0 },
  ])
  for (const [name, key] of Object.entries(keys)) {
    const object = await env.MEDIA.get(key)
    expect(object).not.toBeNull()
    expect(await object?.text()).toBe(name === 'upload' ? 'abc' : name)
    expect(object?.httpMetadata?.contentType).toBe('image/png')
  }
}

describe('真实Workers恢复业务种子支撑（初始状态）', () => {
  it('真实账务20-10、未知hash R2原图及两种原生冻结计划，全部非目标保持', async () => {
    const f = await setupTakedownRuntimeFixture()
    try {
      const started = Date.now()
      const seed = await seedTakedownRecovery(f.env)
      expect(Date.parse(seed.now)).toBeGreaterThanOrEqual(started)
      expect(Date.parse(seed.now)).toBeLessThanOrEqual(Date.now())
      expect(Date.parse(seed.dueAt) - Date.parse(seed.now)).toBe(365 * 86400_000)
      await assertSeed(f.env, seed)
      expect(await (await f.env.MEDIA.get(f.todayBackupKey))?.text()).toBe('runtime-existing-backup-marker')
    } finally { await f.close() }
  })

  it('显式缺举报历史只删除报告，不改冻结来源、三账或真实物理对象', async () => {
    const f = await setupTakedownRuntimeFixture()
    try {
      const seed = await seedTakedownRecovery(f.env)
      const before = await seed.snapshot()
      await seed.removeReportHistory()
      expect(await seed.snapshot()).toEqual({ ...before,
        takedown_requests: before.takedown_requests.filter(row => row.id !== id.remove) })
      for (const [name, key] of Object.entries(keys)) {
        expect(await (await f.env.MEDIA.get(key))?.text()).toBe(name === 'upload' ? 'abc' : name)
      }
      expect(await (await f.env.MEDIA.get(f.todayBackupKey))?.text()).toBe('runtime-existing-backup-marker')
    } finally { await f.close() }
  })
})
