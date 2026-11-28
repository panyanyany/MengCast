import { describe, expect, it } from 'vitest'
import { createD1MediaRetentionOutputStore } from '../../src/server/platform/database/d1-media-retention-output-store'
import { createD1GenerationAccessStore } from '../../src/server/platform/database/generation-access-store'
import { setupTakedownRuntimeFixture } from './takedown-runtime-fixture'
import { seedRetentionInheritance, inheritanceIds as id, inheritanceKeys as keys } from './retention-inheritance-seed'
import { recoverySeedSnapshot, recoveryDigest } from './takedown-recovery-seed'

type Snapshot = Awaited<ReturnType<typeof recoverySeedSnapshot>>
const sharedAt = '2035-02-11T12:00:00.000Z'
const command = { generationId: id.source, eligibleBefore: '2035-01-11T00:00:00.000Z', now: '2035-02-12T00:00:00.000Z' }
const shareId = 'retention-output-runtime-share'

/** 全字段静态排序，不从实际认领返回取业务字段作为期望。 */
function sorted(state: Snapshot) {
  return Object.fromEntries(Object.entries(state).map(([table, rows]) => [table,
    [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))]))
}

/** 包含本目标和全部隔离body及备份；prepared不表示任何物理文件被删除。 */
async function physical(env: Env, backupKey: string) {
  for (const [name, key] of Object.entries(keys)) {
    expect(await (await env.MEDIA.get(key))?.text()).toBe(name === 'upload' ? 'abc' : name)
  }
  expect(await (await env.MEDIA.get(backupKey))?.text()).toBe('runtime-existing-backup-marker')
}

/** 全十七表及双账户三账一起核验；来源变化不得影响旧A计划、reserved B或隔离行。 */
async function assertState(env: Env, expected: Snapshot, backupKey: string) {
  const state = await recoverySeedSnapshot(env)
  expect(Object.keys(state)).toHaveLength(17)
  expect(sorted(state)).toEqual(sorted(expected))
  expect(state.users).toHaveLength(2)
  for (const user of state.users) {
    expect(user.credits).toBe(10)
    expect(state.credit_ledger.filter(row => row.user_id === user.id).reduce((sum, row) => sum + Number(row.delta), 0)).toBe(10)
    expect(state.credit_grants.filter(row => row.user_id === user.id).reduce((sum, row) => sum + Number(row.remaining), 0)).toBe(10)
  }
  await physical(env, backupKey)
}

/** 复用实际账务与R2种子，分享经真实资格能力；succeeded本身是明确的可信旧历史。 */
async function seed(env: Env, known: boolean) {
  const original = await seedRetentionInheritance(env, known)
  expect(await createD1GenerationAccessStore(env.DB).saveShare({ generationId: id.source, userId: id.owner,
    shareId, posterKey: keys.poster, now: sharedAt })).toBe(true)
  const before: Snapshot = { ...original.before, generations: original.before.generations.map(row => row.id === id.source
    ? { ...row, share_id: shareId, shared_at: sharedAt, share_poster_key: keys.poster, updated_at: sharedAt } : row) }
  return before
}

/** 独立字面完整计划，关联hash只冻结已知来源；非适用字段均NULL。 */
function claim(known: boolean) {
  const operation = { id: `retention_output:${id.source}`, kind: 'retention_output', status: 'prepared',
    created_at: command.now, prepared_at: command.now, completed_at: null, last_attempt_at: null,
    source_id: id.source, source_user_id: id.owner, source_r2_key: keys.output,
    source_upload_id: id.upload, source_sha256: known ? recoveryDigest : null,
    source_upload_expired_at: null, sha256: null, report_id: null, action: null, admin_id: null, resolution_note: null }
  const targets = [{ operation_id: operation.id, kind: 'generation', target_id: id.source, user_id: id.owner,
    r2_key: keys.output, poster_key: keys.poster, refund_required: 0, notify_owner: 0, captured_live: 1 }]
  return { operation, targets }
}

/** 只允许生成expired/updated和本计划、单目标新增；双物理指针与share_id保留。 */
function withClaim(before: Snapshot, known: boolean): Snapshot {
  const plan = claim(known)
  return { ...before,
    generations: before.generations.map(row => row.id === id.source ? { ...row, expired_at: command.now, updated_at: command.now } : row),
    media_cleanup_operations: [...before.media_cleanup_operations, plan.operation],
    media_cleanup_targets: [...before.media_cleanup_targets, ...plan.targets] }
}

describe('当前Node成片认领adapter调用真实Workers D1绑定（非默认Cron装配）', () => {
  for (const known of [false, true]) it(`knownHash=${known}严格截止、首次及新工厂重放，真实R2不变`, async () => {
    const f = await setupTakedownRuntimeFixture()
    try {
      const before = await seed(f.env, known)
      await assertState(f.env, before, f.todayBackupKey)
      const store = createD1MediaRetentionOutputStore(f.env.DB)
      expect(await store.claimOutput({ ...command, eligibleBefore: '2035-01-01T00:00:00.000Z' }))
        .toEqual({ kind: 'ineligible' })
      await assertState(f.env, before, f.todayBackupKey)
      expect(await store.claimOutput(command)).toEqual({ kind: 'prepared', ...claim(known) })
      const expected = withClaim(before, known)
      await assertState(f.env, expected, f.todayBackupKey)
      expect(await createD1MediaRetentionOutputStore(f.env.DB).claimOutput({ ...command,
        eligibleBefore: '2000-01-01T00:00:00.000Z', now: '2036-01-01T00:00:00.000Z' }))
        .toEqual({ kind: 'existing', ...claim(known) })
      await assertState(f.env, expected, f.todayBackupKey)
    } finally { await f.close() }
  })

  it('真实尾CHECK全批回滚后重试，实际删源后仍保留冻结责任与全部R2', async () => {
    const f = await setupTakedownRuntimeFixture()
    try {
      const before = await seed(f.env, true)
      await assertState(f.env, before, f.todayBackupKey)
      await f.env.DB.prepare('CREATE TABLE runtime_output_guard(ok INTEGER CONSTRAINT runtime_output_check CHECK(ok=1))').run()
      // 一个prepare提交完整trigger；初始化SQL成功不能冒充认领业务已经触发约束。
      await f.env.DB.prepare(`CREATE TRIGGER runtime_output_guard AFTER UPDATE OF expired_at ON generations
        WHEN NEW.id='inherit-source' AND NEW.expired_at IS NOT OLD.expired_at
        BEGIN INSERT INTO runtime_output_guard VALUES(0); END`).run()
      await expect(createD1MediaRetentionOutputStore(f.env.DB).claimOutput(command)).rejects.toThrow('runtime_output_check')
      await assertState(f.env, before, f.todayBackupKey)
      await f.env.DB.prepare('DROP TRIGGER runtime_output_guard').run()
      expect(await createD1MediaRetentionOutputStore(f.env.DB).claimOutput(command))
        .toEqual({ kind: 'prepared', ...claim(true) })
      const prepared = withClaim(before, true)
      await assertState(f.env, prepared, f.todayBackupKey)
      // 只调用真实数据库访问删除，不冒充完整注销或物理删除执行器。
      expect(await createD1GenerationAccessStore(f.env.DB).deleteOwned({ generationId: id.source,
        userId: id.owner, now: '2035-02-13T00:00:00.000Z' })).toBe(true)
      const deleted = { ...prepared, generations: prepared.generations.filter(row => row.id !== id.source) }
      await assertState(f.env, deleted, f.todayBackupKey)
      expect(await createD1MediaRetentionOutputStore(f.env.DB).claimOutput({ ...command,
        eligibleBefore: '2000-01-01T00:00:00.000Z', now: '2036-01-01T00:00:00.000Z' }))
        .toEqual({ kind: 'existing', ...claim(true) })
      await assertState(f.env, deleted, f.todayBackupKey)
    } finally { await f.close() }
  })
})
