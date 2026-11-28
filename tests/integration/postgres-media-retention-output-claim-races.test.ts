import { describe, expect, it } from 'vitest'
import { createPostgresMediaRetentionOutputStore } from '../../src/server/platform/database/postgres-media-retention-output-store'
import { createPostgresMediaRetentionUploadStore } from '../../src/server/platform/database/postgres-media-retention-upload-store'
import { setupMediaRetentionOutputFixture, expectedRetentionOutputPlan, withRetentionOutputClaim } from './media-retention-output-fixture'
import { assertRetentionRaceSnapshot, boundedRetention, closeRetentionRaceClients, expectedRetentionClaim,
  openRetentionRaceClient, settleRetention, waitRetentionBlocker, withRetentionClaim } from './media-retention-race-support'

/** 真实同op锁竞争；第三事务必须提交同一个upload，不能用延时猜测只读进展。 */
describe('PG同源成片双认领与同上传独立提交', () => {
  for (const first of [0, 1]) it(`命令${first}先提交，后到者沿首次冻结值且不阻塞同upload认领`, async () => {
    const f = await setupMediaRetentionOutputFixture('postgres', 'known-hash')
    const clients: Array<Awaited<ReturnType<typeof openRetentionRaceClient>>> = []
    const running: Array<ReturnType<typeof settleRetention>> = []
    try {
      const commands = [f.command, { ...f.command,
        now: '2035-02-11T00:00:00.000Z', eligibleBefore: '2035-01-12T00:00:00.000Z' }]
      const firstCommand = commands[first]!, secondCommand = commands[1 - first]!
      const outputClaim = expectedRetentionOutputPlan(f.source, firstCommand.now)
      const uploadNow = '2035-02-12T00:00:00.000Z'
      const uploadClaim = expectedRetentionClaim({ id: f.ids.upload, userId: f.ids.owner,
        key: f.keys.upload, hash: 'known-hash' }, uploadNow)
      clients.push(await openRetentionRaceClient(f.h.pool!, true))
      clients.push(await openRetentionRaceClient(f.h.pool!))
      clients.push(await openRetentionRaceClient(f.h.pool!))
      const [a, b, c] = clients
      expect(new Set(clients.map(client => client.pid)).size).toBe(3)
      const firstTask = settleRetention(createPostgresMediaRetentionOutputStore(a.pool).claimOutput(firstCommand))
      running.push(firstTask)
      await boundedRetention(Promise.race([a.reached, firstTask.then(result => {
        if (result.status === 'rejected') throw result.reason
        throw new Error('First output claim missed real COMMIT gate')
      })]))
      expect(a.ended()).toBeNull()
      expect(a.releases()).toBe(0)
      const secondTask = settleRetention(createPostgresMediaRetentionOutputStore(b.pool).claimOutput(secondCommand))
      running.push(secondTask)
      const blockers = await waitRetentionBlocker(f.h.pool!, a.pid, b.pid, secondTask)
      expect(blockers).toContain(a.pid)
      // 第三事务不是另一个来源：必须成功锁定并认领A曾只读关联的同一个原upload。
      const thirdTask = settleRetention(createPostgresMediaRetentionUploadStore(c.pool).claimUpload({
        uploadId: f.ids.upload, eligibleBefore: f.uploadBefore, now: uploadNow }))
      running.push(thirdTask)
      expect(await boundedRetention(thirdTask)).toEqual({ status: 'fulfilled', value: { kind: 'prepared', ...uploadClaim } })
      expect(c.ended()).toBe('COMMIT')
      expect(c.releases()).toBe(1)
      expect(a.ended()).toBeNull()
      expect(a.releases()).toBe(0)
      expect(b.ended()).toBeNull()
      expect(b.releases()).toBe(0)
      const thirdOnly = withRetentionClaim(f.before, uploadClaim)
      await assertRetentionRaceSnapshot(f, thirdOnly, Object.values(f.keys))
      // 第三实际COMMIT之后再次核指定阻塞，不能把提前结束的B冒充仍在等待。
      const stillBlocked = await waitRetentionBlocker(f.h.pool!, a.pid, b.pid, secondTask)
      expect(stillBlocked).toContain(a.pid)
      a.releaseGate()
      expect(await boundedRetention(firstTask)).toEqual({ status: 'fulfilled', value: { kind: 'prepared', ...outputClaim } })
      expect(await boundedRetention(secondTask)).toEqual({ status: 'fulfilled', value: { kind: 'existing', ...outputClaim } })
      for (const client of clients) {
        expect(client.ended()).toBe('COMMIT')
        expect(client.releases()).toBe(1)
      }
      const expected = withRetentionOutputClaim(thirdOnly, outputClaim)
      await assertRetentionRaceSnapshot(f, expected, Object.values(f.keys))
      expect(await createPostgresMediaRetentionOutputStore(f.h.pool!).claimOutput(secondCommand))
        .toEqual({ kind: 'existing', ...outputClaim })
      await assertRetentionRaceSnapshot(f, expected, Object.values(f.keys))
      process.stdout.write(`output same-op evidence ${JSON.stringify({ first, holder: a.pid, waiter: b.pid,
        independent: c.pid, blockers, stillBlocked, sameUploadCommittedBeforeHolderRelease: true,
        ends: clients.map(client => client.ended()), releases: clients.map(client => client.releases()) })}\n`)
    } finally {
      for (const client of clients) client.releaseGate()
      await Promise.allSettled(running)
      try { await closeRetentionRaceClients(clients) } finally { await f.h.close() }
    }
  })
})
