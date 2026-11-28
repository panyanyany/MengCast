import { describe, expect, it } from 'vitest'
import type { MediaCleanupOperationRow } from '../../src/server/media-cleanup-store'
import { createD1MediaRetentionRecoveryStore } from '../../src/server/platform/database/d1-media-retention-recovery-store'
import { createPostgresMediaRetentionRecoveryStore } from '../../src/server/platform/database/postgres-media-retention-recovery-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'

const eligibleBefore = '2035-01-05T00:05:00.000Z', now = '2035-01-05T00:10:00.000Z'
const unusualUser = "用户' OR 1=1 --😀"
const users: Array<[string, string | null]> = [['a-output', 'A'], ['a-upload', 'A'], ['b-output', 'B'],
  ['blank-user', ''], ['null-user', null], ['unusual-user', unusualUser]]
type Fixture = Awaited<ReturnType<typeof setup>>

/** 只有候选header，不造可删除计划；用户范围来自可信宿主组装参数。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  const operations: MediaCleanupOperationRow[] = users.map(([id, userId]) => ({
    id, kind: id === 'a-upload' ? 'retention_upload' : 'retention_output', status: 'prepared', created_at: now,
    source_id: null, report_id: null, action: null, admin_id: null, resolution_note: null,
    source_upload_id: null, source_user_id: userId, source_r2_key: null, source_sha256: null,
    source_upload_expired_at: null, sha256: null, prepared_at: now, completed_at: null, last_attempt_at: null,
  }))
  try {
    await h.seed({ userId: 'owner', orderId: 'order', generationId: 'generation' })
    for (const row of operations) {
      const columns = Object.keys(row), markers = columns.map((_, i) => h.d1 ? '?' : `$${i + 1}`)
      await h.database.execute(`INSERT INTO media_cleanup_operations(${columns.join(',')}) VALUES (${markers.join(',')})`, Object.values(row))
    }
    const before = await recoveryStoreSnapshot(h)
    expect(Object.keys(before)).toHaveLength(17)
    expect(before.media_cleanup_targets).toEqual([])
    return { h, operations, before, snapshot: () => recoveryStoreSnapshot(h) }
  } catch (error) { await h.close(); throw error }
}

/** 两个原生工厂都在SQL层限定；不能先更新别人attempt再在返回值过滤。 */
function scoped(f: Fixture, options: { userId?: string } = {}) {
  return f.h.d1 ? createD1MediaRetentionRecoveryStore(f.h.d1, options)
    : createPostgresMediaRetentionRecoveryStore(f.h.pool!, options)
}

for (const backend of ['d1', 'postgres'] as const) describe(`${backend}保留期恢复可信用户范围`, () => {
  /** 每例独立库，完成或失败都释放真实连接。 */
  async function using(run: (f: Fixture) => Promise<void>) {
    const f = await setup(backend)
    try { await run(f) } finally { await f.h.close() }
  }

  it('A候选只含A两kind，手工传B/NULL/其它用户id不能认领或改任何表', async () => {
    await using(async f => {
      const store = scoped(f, { userId: 'A' })
      expect(await store.dueIds({ eligibleBefore, limit: 20 })).toEqual(['a-output', 'a-upload'])
      for (const id of ['b-output', 'null-user', 'blank-user', 'unusual-user']) {
        expect(await store.claimAttempt({ id, now, eligibleBefore })).toBeNull()
        expect(await f.snapshot()).toEqual(f.before)
      }
      expect(await store.claimAttempt({ id: 'a-output', now, eligibleBefore }))
        .toEqual({ ...f.operations[0], last_attempt_at: now })
      const expected = { ...f.before, media_cleanup_operations: f.before.media_cleanup_operations.map(row => row.id === 'a-output'
        ? { ...row, last_attempt_at: now } : row) }
      expect(await f.snapshot()).toEqual(expected)
      expect(await scoped(f, { userId: 'A' }).dueIds({ eligibleBefore, limit: 20 })).toEqual(['a-upload'])
      expect(await store.claimAttempt({ id: 'a-output', now, eligibleBefore })).toBeNull()
      expect(await f.snapshot()).toEqual(expected)
    })
  })

  it('默认全局与显式空options兼容，B和NULL候选仍可正常认领', async () => {
    await using(async f => {
      const ids = users.map(([id]) => id)
      expect(await scoped(f).dueIds({ eligibleBefore, limit: 20 })).toEqual(ids)
      expect(await scoped(f, {}).dueIds({ eligibleBefore, limit: 20 })).toEqual(ids)
      let expected = f.before
      for (const id of ['b-output', 'null-user']) {
        expect(await scoped(f).claimAttempt({ id, now, eligibleBefore }))
          .toEqual({ ...f.operations.find(row => row.id === id)!, last_attempt_at: now })
        expected = { ...expected, media_cleanup_operations: expected.media_cleanup_operations.map(row => row.id === id
          ? { ...row, last_attempt_at: now } : row) }
        expect(await f.snapshot()).toEqual(expected)
      }
    })
  })

  for (const [userId, id] of [[unusualUser, 'unusual-user'], ['', 'blank-user']]) it(`绑定用户${id}不注入且空串不是全局`, async () => {
    await using(async f => {
      const store = scoped(f, { userId })
      expect(await store.dueIds({ eligibleBefore, limit: 20 })).toEqual([id])
      expect(await store.claimAttempt({ id: 'a-output', now, eligibleBefore })).toBeNull()
      expect(await f.snapshot()).toEqual(f.before)
      expect(await store.claimAttempt({ id: id!, now, eligibleBefore }))
        .toEqual({ ...f.operations.find(row => row.id === id)!, last_attempt_at: now })
      expect(await f.snapshot()).toEqual({ ...f.before, media_cleanup_operations: f.before.media_cleanup_operations.map(row => row.id === id
        ? { ...row, last_attempt_at: now } : row) })
    })
  })
})
