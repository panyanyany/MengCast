import { expect, it } from 'vitest'
import { setupTakedownRuntimeFixture } from './takedown-runtime-fixture'
import { recoverySeedSnapshot } from './takedown-recovery-seed'
import { createD1MediaRetentionUploadStore } from '../../src/server/platform/database/d1-media-retention-upload-store'
import { createD1MediaRetentionOutputStore } from '../../src/server/platform/database/d1-media-retention-output-store'

/** 使用真实构建scheduled入口、真实D1计划与R2，不从Node直接执行未来runner。 */
it('默认Workers恢复prepared到期责任、删除真实R2，保留隔离对象且重复调度无业务变更', async () => {
  const f = await setupTakedownRuntimeFixture()
  const old = '2000-01-01T00:00:00.000Z', preparedAt = '2001-01-01T00:00:00.000Z'
  const keys = { upload: 'uploads/retention/original', output: 'outputs/retention/finished.mp4',
    poster: 'outputs/retention/finished-share.jpg', other: 'templates/retention/isolated.mp4' }
  try {
    const now = new Date().toISOString()
    await f.env.DB.batch([
      f.env.DB.prepare('INSERT INTO users(id,email,created_at) VALUES (?,?,?)')
        .bind('retention-owner', 'retention-owner@example.test', now),
      f.env.DB.prepare(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at)
        VALUES ('retention-upload','retention-owner',?,'image/png',3,?)`).bind(keys.upload, old),
      // 成功历史是明确可信种子，不冒充服务商生成或绕过账务写余额。
      f.env.DB.prepare(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,
        upload_id,provider,status,output_r2_key,share_poster_key,completed_at,created_at,updated_at)
        VALUES ('retention-generation','retention-owner','default','short',5,0,'retention-upload','mock',
        'succeeded',?,?,?,?,?)`).bind(keys.output, keys.poster, old, old, old),
    ])
    for (const key of Object.values(keys)) await f.env.MEDIA.put(key, key)
    // 两个真实原生认领已使来源过期；旧delete-before-mark维护会漏掉这些prepared责任。
    expect((await createD1MediaRetentionUploadStore(f.env.DB).claimUpload({ uploadId: 'retention-upload',
      eligibleBefore: preparedAt, now: preparedAt })).kind).toBe('prepared')
    expect((await createD1MediaRetentionOutputStore(f.env.DB).claimOutput({ generationId: 'retention-generation',
      eligibleBefore: preparedAt, now: preparedAt })).kind).toBe('prepared')
    const before = await recoverySeedSnapshot(f.env)
    const result = await f.scheduled()
    expect(result.outcome).toBe('ok')
    await expect.poll(async () => (await recoverySeedSnapshot(f.env)).media_cleanup_operations
      .map(row => row.status), { timeout: 8000 }).toEqual(['completed', 'completed'])
    // 独立GC每前缀扫一页；小清单尾页为NULL，仍须精确推进一次revision。
    const gcState = (revision: number) => ['outputs/', 'uploads/'].map(prefix => ({ prefix, cursor: null, revision }))
    await expect.poll(async () => (await recoverySeedSnapshot(f.env)).media_gc_state, { timeout: 8000 }).toEqual(gcState(1))
    const after = await recoverySeedSnapshot(f.env)
    for (const table of Object.keys(before)) {
      if (table === 'media_gc_state') expect(after[table]).toEqual(gcState(1))
      else if (!['generations', 'media_cleanup_operations'].includes(table)) expect(after[table]).toEqual(before[table])
    }
    expect(after.generations).toEqual(before.generations.map(row => ({ ...row,
      output_r2_key: null, share_poster_key: null, updated_at: expect.any(String) })))
    expect(after.media_cleanup_operations).toEqual(before.media_cleanup_operations.map(row => ({ ...row,
      status: 'completed', completed_at: expect.any(String), last_attempt_at: expect.any(String) })))
    for (const key of [keys.upload, keys.output, keys.poster]) expect(await f.env.MEDIA.get(key)).toBeNull()
    expect(await (await f.env.MEDIA.get(keys.other))?.text()).toBe(keys.other)
    expect(await (await f.env.MEDIA.get(f.todayBackupKey))?.text()).toBe('runtime-existing-backup-marker')
    expect((await f.scheduled()).outcome).toBe('ok')
    await expect.poll(async () => (await recoverySeedSnapshot(f.env)).media_gc_state, { timeout: 8000 }).toEqual(gcState(2))
    expect(await recoverySeedSnapshot(f.env)).toEqual({ ...after, media_gc_state: gcState(2) })
    expect(await (await f.env.MEDIA.get(keys.other))?.text()).toBe(keys.other)
  } finally { await f.close() }
})

/** 旧维护真实失败时，prepared责任仍须由独立定时分支完成，GC不能代替责任收尾。 */
it('失败的会话维护不阻断到期prepared上传的物理恢复与完成', async () => {
  const f = await setupTakedownRuntimeFixture()
  const key = 'uploads/retention-independent/original', old = '2000-01-01T00:00:00.000Z'
  try {
    await f.seedExpiredSession(true)
    await f.env.DB.prepare(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at)
      VALUES ('independent-upload','runtime-user',?,'image/png',1,?)`).bind(key, old).run()
    await f.env.MEDIA.put(key, 'independent-original')
    expect((await createD1MediaRetentionUploadStore(f.env.DB).claimUpload({ uploadId: 'independent-upload',
      eligibleBefore: '2001-01-01T00:00:00.000Z', now: '2001-01-01T00:00:00.000Z' })).kind).toBe('prepared')
    const before = await recoverySeedSnapshot(f.env)
    expect((await f.scheduled()).outcome).toBe('exception')
    await expect.poll(async () => (await recoverySeedSnapshot(f.env)).media_cleanup_operations
      .map(row => row.status), { timeout: 8000 }).toEqual(['completed'])
    const gcState = ['outputs/', 'uploads/'].map(prefix => ({ prefix, cursor: null, revision: 1 }))
    await expect.poll(async () => (await recoverySeedSnapshot(f.env)).media_gc_state, { timeout: 8000 }).toEqual(gcState)
    expect(await recoverySeedSnapshot(f.env)).toEqual({ ...before, media_gc_state: gcState,
      media_cleanup_operations: before.media_cleanup_operations.map(row => ({ ...row, status: 'completed',
        completed_at: expect.any(String), last_attempt_at: expect.any(String) })) })
    expect(await f.env.MEDIA.get(key)).toBeNull()
    expect(await f.session()).not.toBeNull()
    expect(await (await f.env.MEDIA.get(f.todayBackupKey))?.text()).toBe('runtime-existing-backup-marker')
  } finally { await f.close() }
})
