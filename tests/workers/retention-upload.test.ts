import { describe, expect, it } from 'vitest'
import { createD1MediaRetentionUploadStore } from '../../src/server/platform/database/d1-media-retention-upload-store'
import { createD1UploadWriteStore } from '../../src/server/platform/database/d1-upload-write-store'
import { setupTakedownRuntimeFixture } from './takedown-runtime-fixture'
import { recoverySeedSnapshot } from './takedown-recovery-seed'

const now = '2035-02-10T00:00:00.000Z'
const cutoff = '2035-02-03T00:00:00.000Z'
const old = '2035-01-01T00:00:00.000Z'
const readyId = "旧:源'😀"
const readyKey = "uploads/owner/旧'原图😀"
const keys = [readyKey, 'uploads/owner/pending', 'uploads/owner/boundary', 'uploads/owner/active', 'uploads/other/isolated']
type Snapshot = Awaited<ReturnType<typeof recoverySeedSnapshot>>

/** 全表仅按静态JSON排序，字段值参与完整比较，不从实际结果补期望。 */
function sorted(state: Snapshot): Snapshot {
  return Object.fromEntries(Object.entries(state).map(([table, rows]) => [table,
    [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  ]))
}

/** 准备合法零费用活跃任务及历史ready；pending必须通过实际原生预约。 */
async function seed(env: Env) {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users(id,email,status,created_at) VALUES ('owner','owner@example.test','active',?),('other','other@example.test','active',?)")
      .bind(old, old),
    env.DB.prepare(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,sha256,created_at,write_state)
      VALUES (?,'owner',?,'image/png',3,NULL,?,'ready'),
      ('boundary','owner',?,'image/png',3,NULL,?,'ready'),
      ('active','owner',?,'image/png',3,NULL,?,'ready'),
      ('isolated','other',?,'image/png',3,'isolated-hash',?,'ready')`)
      .bind(readyId, readyKey, old, keys[2], cutoff, keys[3], old, keys[4], old),
    env.DB.prepare(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,
      upload_id,provider,status,created_at,updated_at)
      VALUES ('active-job','owner','default','short',5,0,'active','mock','queued',?,?)`).bind(old, old),
  ])
  const reserved = await createD1UploadWriteStore(env.DB).reserve({ id: 'pending', userId: 'owner',
    r2Key: keys[1], contentType: 'image/png', sizeBytes: 3, sha256: 'pending-hash', createdAt: old })
  expect(reserved).toBe('reserved')
  // 真实R2写入在认领前完成；历史NULL哈希不是当前预约writer的新行为。
  for (const key of keys) await env.MEDIA.put(key, `body:${key}`)
}

/** 独立字面包含所有持久字段，prepared不表示物理已删除。 */
function expectedClaim(id: string, key: string, hash: string | null) {
  const operation = {
    id: `retention_upload:${id}`, kind: 'retention_upload', status: 'prepared',
    created_at: now, prepared_at: now, completed_at: null, last_attempt_at: null,
    source_id: null, report_id: null, action: null, admin_id: null, resolution_note: null,
    source_upload_id: id, source_user_id: 'owner', source_r2_key: key,
    source_sha256: hash, source_upload_expired_at: null, sha256: null,
  }
  const targets = [{ operation_id: operation.id, kind: 'upload', target_id: id, user_id: 'owner',
    r2_key: key, poster_key: null, refund_required: 0, notify_owner: 0, captured_live: 1 }]
  return { operation, targets }
}

/** 十七表只允许来源过期及本计划/目标新增，其他账户、费用、分享及GC进度保留。 */
function expectedSnapshot(before: Snapshot, claim: ReturnType<typeof expectedClaim>): Snapshot {
  return { ...before,
    uploads: before.uploads.map(row => row.id === claim.operation.source_upload_id ? { ...row, expired_at: now } : row),
    media_cleanup_operations: [...before.media_cleanup_operations, claim.operation],
    media_cleanup_targets: [...before.media_cleanup_targets, ...claim.targets],
  }
}

/** 包含每个目标和隔离对象的完整body、备份，认领不能执行物理删除。 */
async function assertPhysical(env: Env, backupKey: string) {
  for (const key of keys) expect(await (await env.MEDIA.get(key))?.text()).toBe(`body:${key}`)
  expect(await (await env.MEDIA.get(backupKey))?.text()).toBe('runtime-existing-backup-marker')
}

describe('当前Node上传认领adapter调用真实Workers D1绑定（非默认Cron装配）', () => {
  it('ready和真实pending首次/重放验证changes链与meta，全部对象仍存在', async () => {
    const f = await setupTakedownRuntimeFixture()
    try {
      await seed(f.env)
      const store = createD1MediaRetentionUploadStore(f.env.DB)
      let expected = await recoverySeedSnapshot(f.env)
      expect(Object.keys(expected)).toHaveLength(17)
      expect(expected.media_cleanup_operations).toEqual([])
      expect(expected.media_cleanup_targets).toEqual([])
      for (const source of [{ id: readyId, key: readyKey, hash: null },
        { id: 'pending', key: keys[1], hash: 'pending-hash' }]) {
        const claim = expectedClaim(source.id, source.key, source.hash)
        expect(await store.claimUpload({ uploadId: source.id, eligibleBefore: cutoff, now }))
          .toEqual({ kind: 'prepared', ...claim })
        expected = expectedSnapshot(expected, claim)
        expect(sorted(await recoverySeedSnapshot(f.env))).toEqual(sorted(expected))
        expect(await createD1MediaRetentionUploadStore(f.env.DB).claimUpload({ uploadId: source.id,
          eligibleBefore: '2000-01-01T00:00:00.000Z', now: '2036-01-01T00:00:00.000Z' }))
          .toEqual({ kind: 'existing', ...claim })
        expect(sorted(await recoverySeedSnapshot(f.env))).toEqual(sorted(expected))
        await assertPhysical(f.env, f.todayBackupKey)
      }
    } finally { await f.close() }
  })

  it('截止等号和queued/processing引用均拒绝，全表及隔离物理对象保持', async () => {
    const f = await setupTakedownRuntimeFixture()
    try {
      await seed(f.env)
      const store = createD1MediaRetentionUploadStore(f.env.DB)
      const before = await recoverySeedSnapshot(f.env)
      for (const uploadId of ['boundary', 'active']) {
        expect(await store.claimUpload({ uploadId, eligibleBefore: cutoff, now })).toEqual({ kind: 'ineligible' })
        expect(sorted(await recoverySeedSnapshot(f.env))).toEqual(sorted(before))
      }
      await f.env.DB.prepare("UPDATE generations SET status='processing' WHERE id='active-job'").run()
      const expected = { ...before, generations: before.generations.map(row => ({ ...row, status: 'processing' })) }
      expect(await store.claimUpload({ uploadId: 'active', eligibleBefore: cutoff, now })).toEqual({ kind: 'ineligible' })
      expect(sorted(await recoverySeedSnapshot(f.env))).toEqual(sorted(expected))
      await assertPhysical(f.env, f.todayBackupKey)
    } finally { await f.close() }
  })

  it('真实尾CHECK全批回滚，解除后同来源真正prepared，原对象保持', async () => {
    const f = await setupTakedownRuntimeFixture()
    try {
      await seed(f.env)
      const before = await recoverySeedSnapshot(f.env)
      await f.env.DB.prepare('CREATE TABLE runtime_retention_guard(ok INTEGER CONSTRAINT runtime_retention_check CHECK(ok=1))').run()
      // 单个prepare提交完整trigger；不使用exec多行解析，也不把初始化错误计作约束验证。
      await f.env.DB.prepare(`CREATE TRIGGER runtime_retention_guard AFTER UPDATE OF expired_at ON uploads
        WHEN NEW.id='pending' AND NEW.expired_at IS NOT OLD.expired_at
        BEGIN INSERT INTO runtime_retention_guard VALUES(0); END`).run()
      const store = createD1MediaRetentionUploadStore(f.env.DB)
      await expect(store.claimUpload({ uploadId: 'pending', eligibleBefore: cutoff, now }))
        .rejects.toThrow('runtime_retention_check')
      expect(sorted(await recoverySeedSnapshot(f.env))).toEqual(sorted(before))
      await assertPhysical(f.env, f.todayBackupKey)
      await f.env.DB.prepare('DROP TRIGGER runtime_retention_guard').run()
      const claim = expectedClaim('pending', keys[1], 'pending-hash')
      expect(await store.claimUpload({ uploadId: 'pending', eligibleBefore: cutoff, now }))
        .toEqual({ kind: 'prepared', ...claim })
      expect(sorted(await recoverySeedSnapshot(f.env))).toEqual(sorted(expectedSnapshot(before, claim)))
      await assertPhysical(f.env, f.todayBackupKey)
    } finally { await f.close() }
  })
})
