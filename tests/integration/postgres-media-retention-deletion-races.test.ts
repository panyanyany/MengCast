import { describe, expect, it } from 'vitest'
import { deletedEmailHash } from '../../src/server/auth'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { createPostgresMediaRetentionUploadStore } from '../../src/server/platform/database/postgres-media-retention-upload-store'
import { setupMediaRetentionFixture } from './media-retention-fixture'
import { assertRetentionRaceSnapshot, boundedRetention, closeRetentionRaceClients, expectedRetentionClaim,
  openRetentionRaceClient, settleRetention, waitRetentionBlocker, withRetentionClaim } from './media-retention-race-support'
import { seedDeletionIdentity, expectedDeletion, deletionSnapshot } from './media-retention-deletion-support'

describe('PG账号注销与上传到期认领真实锁竞争', () => {
  for (const first of ['deletion', 'retention'] as const) {
    it(`${first}先持上传锁，另一原生事务实际等待并保留正确冻结范围`, async () => {
      const f = await setupMediaRetentionFixture('postgres')
      const clients: Array<Awaited<ReturnType<typeof openRetentionRaceClient>>> = []
      const running: Array<ReturnType<typeof settleRetention>> = []
      try {
        const before = await seedDeletionIdentity(f)
        for (const userId of [f.ids.owner, f.ids.otherOwner]) {
          expect(before.sessions.filter(row => row.user_id === userId)).toHaveLength(1)
          expect(before.email_outbox.filter(row => row.user_id === userId)).toHaveLength(1)
        }
        expect(before.users.find(row => row.id === f.ids.owner)).toMatchObject({ name: '原姓名',
          avatar_url: 'https://example.com/avatar.png', google_sub: 'retention-google-owner', credits: 10 })
        // 预检事务在比赛前结束，身份来自真实领域能力，不手工替代其资格核验。
        const identity = await createPostgresAccountDeletionStore(f.h.pool!).preflight(f.ids.owner)
        expect(identity).toEqual({ id: f.ids.owner, email: 'owner@example.com',
          google_sub: 'retention-google-owner', status: 'active' })
        const hash = await deletedEmailHash({ SESSION_SECRET: 'retention-deletion-secret' }, identity.email)
        const deletionCommand = { expected: identity, emailHash: hash, now: f.now }
        const claimCommand = { uploadId: f.ids.upload, eligibleBefore: f.uploadBefore, now: f.now }
        const claim = expectedRetentionClaim({ id: f.ids.upload, userId: f.ids.owner,
          key: f.keys.upload, hash: null }, f.now)
        clients.push(await openRetentionRaceClient(f.h.pool!, true))
        clients.push(await openRetentionRaceClient(f.h.pool!))
        const [a, b] = clients
        expect(a.pid).not.toBe(b.pid)
        const deletion = createPostgresAccountDeletionStore(first === 'deletion' ? a.pool : b.pool)
        const retention = createPostgresMediaRetentionUploadStore(first === 'retention' ? a.pool : b.pool)
        const firstTask = settleRetention<unknown>(first === 'deletion'
          ? deletion.commit(deletionCommand) : retention.claimUpload(claimCommand))
        running.push(firstTask)
        await boundedRetention(Promise.race([a.reached, firstTask.then(result => {
          if (result.status === 'rejected') throw result.reason
          throw new Error('First transaction missed real COMMIT gate')
        })]))
        expect(a.ended()).toBeNull()
        expect(a.releases()).toBe(0)
        const secondTask = settleRetention<unknown>(first === 'deletion'
          ? retention.claimUpload(claimCommand) : deletion.commit(deletionCommand))
        running.push(secondTask)
        const blockers = await waitRetentionBlocker(f.h.pool!, a.pid, b.pid, secondTask)
        expect(blockers).toContain(a.pid)
        expect(b.ended()).toBeNull()
        await assertRetentionRaceSnapshot(f, before, Object.values(f.keys))
        a.releaseGate()
        const firstResult = await boundedRetention(firstTask), secondResult = await boundedRetention(secondTask)
        let expected = expectedDeletion(before, f.ids.owner, hash, f.now)
        if (first === 'deletion') {
          expect(firstResult).toEqual({ status: 'fulfilled', value: undefined })
          expect(secondResult).toEqual({ status: 'fulfilled', value: { kind: 'ineligible' } })
        } else {
          expect(firstResult).toEqual({ status: 'fulfilled', value: { kind: 'prepared', ...claim } })
          expect(secondResult).toEqual({ status: 'fulfilled', value: undefined })
          // 计划与目标不依赖来源外键；注销不能抹去已认领的物理责任。
          expected = expectedDeletion(withRetentionClaim(before, claim), f.ids.owner, hash, f.now)
        }
        for (const client of clients) {
          expect(client.ended()).toBe('COMMIT')
          expect(client.releases()).toBe(1)
        }
        const observed = { ...f, snapshot: () => deletionSnapshot(f) }
        await assertRetentionRaceSnapshot(observed, expected, Object.values(f.keys))
        if (first === 'retention') {
          expect(await createPostgresMediaRetentionUploadStore(f.h.pool!).claimUpload({ ...claimCommand,
            now: '2035-02-11T00:00:00.000Z' })).toEqual({ kind: 'existing', ...claim })
          await assertRetentionRaceSnapshot(observed, expected, Object.values(f.keys))
        }
        process.stdout.write(`retention deletion evidence ${JSON.stringify({ first, holder: a.pid,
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
