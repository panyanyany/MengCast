import { describe, expect, it } from 'vitest'
import { createPostgresUploadWriteStore } from '../../src/server/platform/database/postgres-upload-write-store'
import { createPostgresMediaRetentionUploadStore } from '../../src/server/platform/database/postgres-media-retention-upload-store'
import { setupMediaRetentionFixture } from './media-retention-fixture'
import { assertRetentionRaceSnapshot, boundedRetention, closeRetentionRaceClients, expectedRetentionClaim,
  openRetentionRaceClient, settleRetention, waitRetentionBlocker, withRetentionClaim,
  type RetentionRaceSnapshot } from './media-retention-race-support'

describe('PG上传激活与到期认领真实锁竞争', () => {
  for (const first of ['activation', 'retention'] as const) {
    it(`${first}先持旧pending上传锁，另一事务等待后按持久状态复核`, async () => {
      const f = await setupMediaRetentionFixture('postgres')
      const clients: Array<Awaited<ReturnType<typeof openRetentionRaceClient>>> = []
      const running: Array<ReturnType<typeof settleRetention>> = []
      try {
        const activateCommand = { id: f.ids.pending, userId: f.ids.owner }
        const claimCommand = { uploadId: f.ids.pending, eligibleBefore: f.uploadBefore, now: f.now }
        // 使用实际reserve留下的身份、旧创建时间及不可变哈希，不伪造可激活来源。
        const claim = expectedRetentionClaim({ id: f.ids.pending, userId: f.ids.owner,
          key: f.keys.pending, hash: 'pending-hash' }, f.now)
        clients.push(await openRetentionRaceClient(f.h.pool!, true))
        clients.push(await openRetentionRaceClient(f.h.pool!))
        const [a, b] = clients
        expect(a.pid).not.toBe(b.pid)
        const upload = createPostgresUploadWriteStore(first === 'activation' ? a.pool : b.pool)
        const retention = createPostgresMediaRetentionUploadStore(first === 'retention' ? a.pool : b.pool)
        const firstTask = settleRetention<unknown>(first === 'activation'
          ? upload.activate(activateCommand) : retention.claimUpload(claimCommand))
        running.push(firstTask)
        await boundedRetention(Promise.race([a.reached, firstTask.then(result => {
          if (result.status === 'rejected') throw result.reason
          throw new Error('First transaction missed real COMMIT gate')
        })]))
        expect(a.ended()).toBeNull()
        expect(a.releases()).toBe(0)
        const secondTask = settleRetention<unknown>(first === 'activation'
          ? retention.claimUpload(claimCommand) : upload.activate(activateCommand))
        running.push(secondTask)
        const blockers = await waitRetentionBlocker(f.h.pool!, a.pid, b.pid, secondTask)
        expect(blockers).toContain(a.pid)
        expect(b.ended()).toBeNull()
        await assertRetentionRaceSnapshot(f, f.before, Object.values(f.keys))
        a.releaseGate()
        const firstResult = await boundedRetention(firstTask)
        const secondResult = await boundedRetention(secondTask)
        const claimed = withRetentionClaim(f.before, claim)
        let expected: RetentionRaceSnapshot
        if (first === 'activation') {
          expect(firstResult).toEqual({ status: 'fulfilled', value: 'ready' })
          expect(secondResult).toEqual({ status: 'fulfilled', value: { kind: 'prepared', ...claim } })
          // 激活不延长原创建时间；旧ready仍到期，唯一额外变更是本上传write_state。
          expected = { ...claimed, uploads: claimed.uploads.map(row =>
            row.id === f.ids.pending ? { ...row, write_state: 'ready' } : row) }
        } else {
          expect(firstResult).toEqual({ status: 'fulfilled', value: { kind: 'prepared', ...claim } })
          expect(secondResult).toEqual({ status: 'fulfilled', value: 'invalid_upload' })
          // 受控拒绝仍真实COMMIT，保留pending过期行及冻结计划，不伪称回滚。
          expected = claimed
        }
        for (const client of clients) {
          expect(client.ended()).toBe('COMMIT')
          expect(client.releases()).toBe(1)
        }
        await assertRetentionRaceSnapshot(f, expected, Object.values(f.keys))
        process.stdout.write(`retention activation evidence ${JSON.stringify({ first, holder: a.pid,
          waiter: b.pid, blockers, holderEnd: a.ended(), waiterEnd: b.ended(),
          logicalReleases: clients.map(client => client.releases()) })}\n`)
      } finally {
        for (const client of clients) client.releaseGate()
        await Promise.allSettled(running)
        try { await closeRetentionRaceClients(clients) } finally { await f.h.close() }
      }
    })
  }
})
