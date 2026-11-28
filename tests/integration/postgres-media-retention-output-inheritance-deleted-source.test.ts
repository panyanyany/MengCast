import { describe, expect, it } from 'vitest'
import { deletedEmailHash } from '../../src/server/auth'
import type { MediaCleanupTargetRow } from '../../src/server/media-cleanup-store'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { createPostgresMediaCleanupCaptureStore } from '../../src/server/platform/database/postgres-media-cleanup-capture-store'
import { createPostgresMediaRetentionOutputStore } from '../../src/server/platform/database/postgres-media-retention-output-store'
import { setupMediaRetentionOutputInheritanceFixture, expectedRetentionOutputCapture } from './media-retention-output-inheritance-fixture'
import { seedDeletionIdentity, expectedDeletion, deletionSnapshot } from './media-retention-deletion-support'
import { assertRetentionRaceSnapshot, boundedRetention, closeRetentionRaceClients, openRetentionRaceClient,
  settleRetention } from './media-retention-race-support'

type RaceClient = Awaited<ReturnType<typeof openRetentionRaceClient>>

/** 透明观察原生gen锁查询返回值，不改变SQL、参数、结果或driver异常。 */
async function observeGenerationRows(race: RaceClient) {
  const client = await race.pool.connect()
  const observations: Array<{ sql: string; rowCount: number | null }> = []
  const proxy = new Proxy(client, { get(target, key) {
    if (key === 'query') return async (sql: string, parameters?: unknown[]) => {
      const result = await target.query(sql, parameters)
      if (sql.startsWith('SELECT g.id FROM generations') && sql.includes('FOR UPDATE')) {
        observations.push({ sql, rowCount: result.rowCount })
      }
      return result
    }
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  return { pool: { connect: async () => proxy }, observations }
}

/** 来源已删除不虚构行锁等待；用真实COMMIT门与独立existing进展证明责任可读。 */
describe('PG成片来源实际注销后继承', () => {
  it('B实际gen查询零行，门内同A重放独立COMMIT，冻结双键仍可继承', async () => {
    const f = await setupMediaRetentionOutputInheritanceFixture('postgres', 'known-hash')
    const clients: RaceClient[] = []
    const running: Array<ReturnType<typeof settleRetention>> = []
    try {
      const before = await seedDeletionIdentity(f)
      for (const userId of [f.ids.owner, f.ids.otherOwner]) {
        expect(before.sessions.filter(row => row.user_id === userId)).toHaveLength(1)
        expect(before.email_outbox.filter(row => row.user_id === userId)).toHaveLength(1)
      }
      expect(before.users.find(row => row.id === f.ids.owner)).toMatchObject({ name: '原姓名',
        avatar_url: 'https://example.com/avatar.png', google_sub: 'retention-google-owner', credits: 10 })
      // 预检先结束，再真实注销；金融回收、匿名化与来源删除均由原生事务负责。
      const deletion = createPostgresAccountDeletionStore(f.h.pool!)
      const identity = await deletion.preflight(f.ids.owner)
      expect(identity).toEqual({ id: f.ids.owner, email: 'owner@example.com',
        google_sub: 'retention-google-owner', status: 'active' })
      const deletedAt = '2035-02-11T12:00:00.000Z'
      const hash = await deletedEmailHash({ SESSION_SECRET: 'retention-output-inheritance-deletion-secret' }, identity.email)
      await deletion.commit({ expected: identity, emailHash: hash, now: deletedAt })
      const deleted = expectedDeletion(before, f.ids.owner, hash, deletedAt)
      const observed = { ...f, snapshot: () => deletionSnapshot(f) }
      const keys = Object.values(f.keys)
      await assertRetentionRaceSnapshot(observed, deleted, keys)
      expect(deleted.generations.some(row => row.id === f.ids.generation)).toBe(false)
      expect(deleted.uploads.some(row => row.id === f.ids.upload)).toBe(false)
      expect(deleted.users.map(row => [row.id, row.credits])).toEqual([[f.ids.otherOwner, 10], [f.ids.owner, 0]])

      clients.push(await openRetentionRaceClient(f.h.pool!, true))
      clients.push(await openRetentionRaceClient(f.h.pool!))
      const [capture, independent] = clients
      expect(capture.pid).not.toBe(independent.pid)
      const observation = await observeGenerationRows(capture)
      const captureTask = settleRetention(createPostgresMediaCleanupCaptureStore(observation.pool).captureReport(f.captureCommand))
      running.push(captureTask)
      await boundedRetention(Promise.race([capture.reached, captureTask.then(result => {
        if (result.status === 'rejected') throw result.reason
        throw new Error('Capture ended before actual COMMIT gate')
      })]))
      expect(observation.observations).toHaveLength(1)
      expect(observation.observations[0].rowCount).toBe(0)
      expect(capture.ended()).toBeNull()
      expect(capture.releases()).toBe(0)
      await assertRetentionRaceSnapshot(observed, deleted, keys)
      // A已有计划在查gen前返回；即使B持有自己的操作/哈希锁，也应真实提交完整原计划。
      const replayCommand = { ...f.claimCommand, now: '2036-01-01T00:00:00.000Z', eligibleBefore: '2000-01-01T00:00:00.000Z' }
      const thirdTask = settleRetention(createPostgresMediaRetentionOutputStore(independent.pool).claimOutput(replayCommand))
      running.push(thirdTask)
      expect(await boundedRetention(thirdTask)).toEqual({ status: 'fulfilled', value: { kind: 'existing', ...f.donor } })
      expect(independent.ended()).toBe('COMMIT')
      expect(independent.releases()).toBe(1)
      expect(capture.ended()).toBeNull()
      expect(capture.releases()).toBe(0)
      await assertRetentionRaceSnapshot(observed, deleted, keys)

      // 缺失来源不再被标记；gen和upload仅继承冻结物理责任，原A的live标记保持不变。
      const targets: MediaCleanupTargetRow[] = [
        { operation_id: 'report:retention-inheritance', kind: 'generation', target_id: 'source', user_id: 'owner',
          r2_key: 'outputs/owner/source.mp4', poster_key: 'outputs/owner/source-share.jpg',
          refund_required: 0, notify_owner: 0, captured_live: 0 },
        { operation_id: 'report:retention-inheritance', kind: 'upload', target_id: 'upload', user_id: 'owner',
          r2_key: "uploads/owner/旧'原图😀", poster_key: null, refund_required: 0, notify_owner: 0, captured_live: 0 },
      ]
      const operation = { ...f.operation, status: 'prepared', prepared_at: f.captureNow }
      capture.releaseGate()
      expect(await boundedRetention(captureTask)).toEqual({ status: 'fulfilled', value: { kind: 'prepared', operation, targets } })
      expect(capture.ended()).toBe('COMMIT')
      expect(capture.releases()).toBe(1)
      const expected = expectedRetentionOutputCapture(f, deleted, targets, { uploadIds: [], generationIds: [] })
      await assertRetentionRaceSnapshot(observed, expected, keys)
      // 新工厂重复调用既有B/A均返回原持久快照，不扩围或重写捕获时间。
      expect(await createPostgresMediaCleanupCaptureStore(f.h.pool!).captureReport({ ...f.captureCommand,
        sha256: 'later-ignored', now: '2037-01-01T00:00:00.000Z' })).toEqual({ kind: 'existing', operation, targets })
      expect(await createPostgresMediaRetentionOutputStore(f.h.pool!).claimOutput(replayCommand))
        .toEqual({ kind: 'existing', ...f.donor })
      await assertRetentionRaceSnapshot(observed, expected, keys)
      process.stdout.write(`deleted output inheritance evidence ${JSON.stringify({ capture: capture.pid, independent: independent.pid,
        generationQuery: observation.observations[0], thirdCommittedBeforeCaptureRelease: true,
        ends: clients.map(client => client.ended()), releases: clients.map(client => client.releases()) })}\n`)
    } finally {
      for (const client of clients) client.releaseGate()
      await Promise.allSettled(running)
      try { await closeRetentionRaceClients(clients) } finally { await f.h.close() }
    }
  })
})
