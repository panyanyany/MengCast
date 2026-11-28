import { describe, expect, it } from 'vitest'
import { deletedEmailHash } from '../../src/server/auth'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { createPostgresMediaCleanupCaptureStore } from '../../src/server/platform/database/postgres-media-cleanup-capture-store'
import { setupMediaRetentionInheritanceFixture, expectedRetentionInheritedTargets } from './media-retention-inheritance-fixture'
import { expectedRetentionCapture } from './media-retention-inheritance-contract'
import { seedDeletionIdentity, expectedDeletion, deletionSnapshot } from './media-retention-deletion-support'
import { assertRetentionRaceSnapshot, boundedRetention, closeRetentionRaceClients,
  openRetentionRaceClient, settleRetention, waitRetentionBlocker } from './media-retention-race-support'

describe('PG实际注销与上传到期责任继承真实竞争', () => {
  for (const first of ['deletion', 'capture'] as const) {
    it(`${first}先提交决定生成目标快照，持久上传责任始终保留`, async () => {
      const f = await setupMediaRetentionInheritanceFixture('postgres')
      const clients: Array<Awaited<ReturnType<typeof openRetentionRaceClient>>> = []
      const running: Array<ReturnType<typeof settleRetention>> = []
      try {
        const before = await seedDeletionIdentity(f)
        for (const userId of [f.ids.owner, f.ids.otherOwner]) {
          expect(before.sessions.filter(row => row.user_id === userId)).toHaveLength(1)
          expect(before.email_outbox.filter(row => row.user_id === userId)).toHaveLength(1)
        }
        expect(before.generations.some(row => row.id === f.ids.generation)).toBe(true)
        // 赛前真实预检先结束，避免把身份检查事务混入锁竞争。
        const identity = await createPostgresAccountDeletionStore(f.h.pool!).preflight(f.ids.owner)
        expect(identity).toEqual({ id: f.ids.owner, email: 'owner@example.com',
          google_sub: 'retention-google-owner', status: 'active' })
        const now = '2035-02-11T12:00:00.000Z'
        const hash = await deletedEmailHash({ SESSION_SECRET: 'retention-deletion-secret' }, identity.email)
        const deletionCommand = { expected: identity, emailHash: hash, now }
        const targets = expectedRetentionInheritedTargets(f.source.key)
          .filter(row => first === 'capture' || row.kind === 'upload')
        const operation = { ...f.operation, status: 'prepared', prepared_at: f.captureNow }
        clients.push(await openRetentionRaceClient(f.h.pool!, true))
        clients.push(await openRetentionRaceClient(f.h.pool!))
        const [a, b] = clients
        expect(a.pid).not.toBe(b.pid)
        const deletion = createPostgresAccountDeletionStore(first === 'deletion' ? a.pool : b.pool)
        const capture = createPostgresMediaCleanupCaptureStore(first === 'capture' ? a.pool : b.pool)
        const firstTask = settleRetention<unknown>(first === 'deletion'
          ? deletion.commit(deletionCommand) : capture.captureReport(f.captureCommand))
        running.push(firstTask)
        await boundedRetention(Promise.race([a.reached, firstTask.then(result => {
          if (result.status === 'rejected') throw result.reason
          throw new Error('First transaction missed real COMMIT gate')
        })]))
        expect(a.ended()).toBeNull()
        expect(a.releases()).toBe(0)
        const secondTask = settleRetention<unknown>(first === 'deletion'
          ? capture.captureReport(f.captureCommand) : deletion.commit(deletionCommand))
        running.push(secondTask)
        const blockers = await waitRetentionBlocker(f.h.pool!, a.pid, b.pid, secondTask)
        expect(blockers).toContain(a.pid)
        expect(b.ended()).toBeNull()
        await assertRetentionRaceSnapshot(f, before, Object.values(f.keys))
        a.releaseGate()
        const firstResult = await boundedRetention(firstTask), secondResult = await boundedRetention(secondTask)
        const captured = { status: 'fulfilled', value: { kind: 'prepared', operation, targets } }
        const deleted = { status: 'fulfilled', value: undefined }
        expect(firstResult).toEqual(first === 'deletion' ? deleted : captured)
        expect(secondResult).toEqual(first === 'deletion' ? captured : deleted)
        // 两个独立命令的已知顺序决定期望，不读取actual返回补全业务字段。
        const expected = first === 'deletion'
          ? expectedRetentionCapture(f, expectedDeletion(before, f.ids.owner, hash, now), targets)
          : expectedDeletion(expectedRetentionCapture(f, before, targets), f.ids.owner, hash, now)
        const observed = { ...f, snapshot: () => deletionSnapshot(f) }
        await assertRetentionRaceSnapshot(observed, expected, Object.values(f.keys))
        for (const client of clients) {
          expect(client.ended()).toBe('COMMIT')
          expect(client.releases()).toBe(1)
        }
        process.stdout.write(`retention inheritance deletion evidence ${JSON.stringify({ first, holder: a.pid,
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
