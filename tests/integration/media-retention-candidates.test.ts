import { describe, expect, it } from 'vitest'
import { createD1MediaRetentionCandidateStore } from '../../src/server/platform/database/d1-media-retention-candidate-store'
import { createPostgresMediaRetentionCandidateStore } from '../../src/server/platform/database/postgres-media-retention-candidate-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const cutoff = '2026-10-28T00:00:00.000Z'
const old = '2026-10-01T00:00:00.000Z'

/** 候选测试只建立来源状态，不模拟原子认领或授予物理删除。 */
async function fixture(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  try {
    await h.database.execute(`INSERT INTO users(id,email,created_at) VALUES
      ('owner','owner@example.com','${old}'),('other','other@example.com','${old}')`)
    const store = h.d1 ? createD1MediaRetentionCandidateStore(h.d1)
      : createPostgresMediaRetentionCandidateStore(h.pool!)
    const values = (n: number) => Array.from({ length: n }, (_, i) => backend === 'd1' ? '?' : `$${i + 1}`).join(',')
    return { h, store,
      /** 各上传以独立对象键持久化，只通过测试自己的字段构造绑定参数。 */
      upload(id: string, created = old, expired: string | null = null, owner = 'owner') {
        return h.database.execute(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at,expired_at)
          VALUES(${values(7)})`, [id, owner, `uploads/${id}`, 'image/jpeg', 1, created, expired])
      },
      /** 仅安排候选所需来源字段；账务变动和清理计划均不在本层执行。 */
      generation(id: string, options: { status?: string; completed?: string | null; key?: string | null;
        removed?: string | null; expired?: string | null; upload?: string; owner?: string } = {}) {
        return h.database.execute(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,
          credits_cost,upload_id,provider,created_at,updated_at,status,completed_at,output_r2_key,removed_at,expired_at)
          VALUES(${values(15)})`, [id, options.owner ?? 'owner', 'default', 'short', 5, 10,
          options.upload ?? 'unused', 'mock', old, old, options.status ?? 'succeeded',
          options.completed === undefined ? old : options.completed,
          options.key === undefined ? `outputs/${id}` : options.key, options.removed ?? null, options.expired ?? null])
      },
    }
  } catch (error) { await h.close(); throw error }
}

for (const backend of ['d1', 'postgres'] as const) describe(`${backend} retention candidates`, () => {
  it('上传排除截止边界、已过期与进行中引用，按时间和id排序并限制用户和数量', async () => {
    const f = await fixture(backend)
    try {
      await f.upload('b'); await f.upload('a'); await f.upload('other', old, null, 'other')
      await f.upload('boundary', cutoff); await f.upload('expired', old, old)
      await f.upload('queued'); await f.upload('processing'); await f.upload('failed'); await f.upload('succeeded')
      for (const status of ['queued', 'processing', 'failed', 'succeeded']) {
        await f.generation(`g-${status}`, { status, upload: status })
      }
      expect(await f.store.uploads({ eligibleBefore: cutoff, limit: 20 })).toEqual(['a', 'b', 'failed', 'other', 'succeeded'])
      expect(await f.store.uploads({ eligibleBefore: cutoff, limit: 2, userId: 'owner' })).toEqual(['a', 'b'])
      expect(await f.store.uploads({ eligibleBefore: cutoff, limit: 20, userId: 'other' })).toEqual(['other'])
      expect(await f.store.uploads({ eligibleBefore: old, limit: 20 })).toEqual([])
      expect(await f.store.uploads({ eligibleBefore: cutoff, limit: 0 })).toEqual([])
    } finally { await f.h.close() }
  })

  it('成片仅选live成功且有对象、完成时间严格早于阈值，NULL与空key不混淆', async () => {
    const f = await fixture(backend)
    try {
      await f.generation('b'); await f.generation('a', { key: '' }); await f.generation('other', { owner: 'other' })
      await f.generation('boundary', { completed: cutoff }); await f.generation('unknown-time', { completed: null })
      await f.generation('no-object', { key: null }); await f.generation('removed', { removed: old })
      await f.generation('expired', { expired: old })
      for (const status of ['queued', 'processing', 'failed']) await f.generation(status, { status })
      expect(await f.store.outputs({ eligibleBefore: cutoff, limit: 20 })).toEqual(['a', 'b', 'other'])
      expect(await f.store.outputs({ eligibleBefore: cutoff, limit: 1, userId: 'owner' })).toEqual(['a'])
      expect(await f.store.outputs({ eligibleBefore: cutoff, limit: 20, userId: 'other' })).toEqual(['other'])
      expect(await f.store.outputs({ eligibleBefore: old, limit: 20 })).toEqual([])
      expect(await f.store.outputs({ eligibleBefore: cutoff, limit: 0 })).toEqual([])
    } finally { await f.h.close() }
  })

  it('原生查询故障保留错误和堆栈，不返回空候选', async () => {
    const f = await fixture(backend)
    try {
      await f.h.database.execute('ALTER TABLE uploads RENAME TO unavailable_uploads')
      const error = await f.store.uploads({ eligibleBefore: cutoff, limit: 20 }).catch((cause: unknown) => cause)
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).stack).toContain('media-retention-candidate-store.ts')
    } finally { await f.h.close() }
  })
})
