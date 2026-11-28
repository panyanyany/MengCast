import { describe, expect, it } from 'vitest'
import { createD1MediaRetentionUploadStore } from '../../src/server/platform/database/d1-media-retention-upload-store'
import { createPostgresMediaRetentionUploadStore } from '../../src/server/platform/database/postgres-media-retention-upload-store'
import { setupMediaRetentionFixture } from './media-retention-fixture'
import { assertRetentionRaceSnapshot, boundedRetention, closeRetentionRaceClients, expectedRetentionClaim, openRetentionRaceClient,
  settleRetention, waitRetentionBlocker, withRetentionClaim } from './media-retention-race-support'

const waiterNow = '2035-02-10T00:00:00.001Z'

describe('上传到期同源认领及独立进度', () => {
  it('D1同SQLite句柄双facade唯一prepared/existing，不冒称两个真实Workers连接', async () => {
    const f = await setupMediaRetentionFixture('d1')
    const running: Array<ReturnType<typeof settleRetention>> = []
    try {
      const a = createD1MediaRetentionUploadStore(f.h.d1!), b = createD1MediaRetentionUploadStore(f.h.d1!)
      const source = { id: f.ids.upload, userId: f.ids.owner, key: f.keys.upload, hash: null }
      const command = { uploadId: source.id, eligibleBefore: f.uploadBefore, now: f.now }
      const claim = expectedRetentionClaim(source, f.now)
      running.push(settleRetention(a.claimUpload(command)))
      running.push(settleRetention(b.claimUpload({ ...command, now: waiterNow })))
      expect(await Promise.all(running)).toEqual([
        { status: 'fulfilled', value: { kind: 'prepared', ...claim } },
        { status: 'fulfilled', value: { kind: 'existing', ...claim } },
      ])
      const expected = withRetentionClaim(f.before, claim)
      await assertRetentionRaceSnapshot(f, expected, Object.values(f.keys))
      expect(await a.claimUpload(command)).toEqual({ kind: 'existing', ...claim })
      expect(await b.claimUpload(command)).toEqual({ kind: 'existing', ...claim })
      await assertRetentionRaceSnapshot(f, expected, Object.values(f.keys))
    } finally {
      await Promise.allSettled(running)
      await f.h.close()
    }
  })

  it('PG同op实际等待，第三来源先COMMIT且A仍未释放，B保留A冻结时间', async () => {
    const f = await setupMediaRetentionFixture('postgres')
    const clients: Array<Awaited<ReturnType<typeof openRetentionRaceClient>>> = []
    const running: Array<ReturnType<typeof settleRetention>> = []
    try {
      const independent = { id: 'independent', userId: f.ids.otherOwner,
        key: 'uploads/other/independent', hash: 'independent-hash' }
      expect(await f.native.upload.reserve({ id: independent.id, userId: independent.userId,
        r2Key: independent.key, sha256: independent.hash, contentType: 'image/png', sizeBytes: 3,
        createdAt: '2035-01-01T00:00:00.000Z' })).toBe('reserved')
      f.present.add(independent.key)
      const before = await f.snapshot(), knownKeys = [...Object.values(f.keys), independent.key]
      // 每个生产store专属物理连接，COMMIT门只能延后真实提交，不能伪造成功。
      clients.push(await openRetentionRaceClient(f.h.pool!, true))
      clients.push(await openRetentionRaceClient(f.h.pool!))
      clients.push(await openRetentionRaceClient(f.h.pool!))
      const [a, b, c] = clients
      expect(new Set(clients.map(client => client.pid)).size).toBe(3)
      const first = createPostgresMediaRetentionUploadStore(a.pool)
      const second = createPostgresMediaRetentionUploadStore(b.pool)
      const third = createPostgresMediaRetentionUploadStore(c.pool)
      const source = { id: f.ids.upload, userId: f.ids.owner, key: f.keys.upload, hash: null }
      const command = { uploadId: source.id, eligibleBefore: f.uploadBefore, now: f.now }
      const claim = expectedRetentionClaim(source, f.now)
      const firstTask = settleRetention(first.claimUpload(command))
      running.push(firstTask)
      await boundedRetention(Promise.race([a.reached, firstTask.then(result => {
        if (result.status === 'rejected') throw result.reason
        throw new Error('First retention transaction missed real COMMIT gate')
      })]))
      expect(a.ended()).toBeNull()
      expect(a.releases()).toBe(0)
      const secondTask = settleRetention(second.claimUpload({ ...command, now: waiterNow }))
      running.push(secondTask)
      const blockers = await waitRetentionBlocker(f.h.pool!, a.pid, b.pid, secondTask)
      expect(blockers).toContain(a.pid)
      const independentClaim = expectedRetentionClaim(independent, f.now)
      const thirdTask = settleRetention(third.claimUpload({ ...command, uploadId: independent.id }))
      running.push(thirdTask)
      expect(await boundedRetention(thirdTask)).toEqual({ status: 'fulfilled', value: { kind: 'prepared', ...independentClaim } })
      expect(c.ended()).toBe('COMMIT')
      expect(c.releases()).toBe(1)
      expect(a.ended()).toBeNull()
      const bOnly = withRetentionClaim(before, independentClaim)
      await assertRetentionRaceSnapshot(f, bOnly, knownKeys)
      expect(await waitRetentionBlocker(f.h.pool!, a.pid, b.pid, secondTask)).toContain(a.pid)
      process.stdout.write(`retention same-op evidence ${JSON.stringify({ holder: a.pid, waiter: b.pid,
        independent: c.pid, blockers, independentCommittedBeforeARelease: true })}\n`)
      a.releaseGate()
      expect(await boundedRetention(firstTask)).toEqual({ status: 'fulfilled', value: { kind: 'prepared', ...claim } })
      expect(await boundedRetention(secondTask)).toEqual({ status: 'fulfilled', value: { kind: 'existing', ...claim } })
      for (const client of clients) {
        expect(client.ended()).toBe('COMMIT')
        expect(client.releases()).toBe(1)
      }
      const expected = withRetentionClaim(bOnly, claim)
      await assertRetentionRaceSnapshot(f, expected, knownKeys)
      expect(await createPostgresMediaRetentionUploadStore(f.h.pool!).claimUpload(command))
        .toEqual({ kind: 'existing', ...claim })
      await assertRetentionRaceSnapshot(f, expected, knownKeys)
    } finally {
      for (const client of clients) client.releaseGate()
      await Promise.allSettled(running)
      try { await closeRetentionRaceClients(clients) } finally { await f.h.close() }
    }
  })
})
