import { describe, expect, it } from 'vitest'
import { createPostgresMediaRetentionUploadStore } from '../../src/server/platform/database/postgres-media-retention-upload-store'
import { createPostgresMediaCleanupCaptureStore } from '../../src/server/platform/database/postgres-media-cleanup-capture-store'
import { setupMediaRetentionFixture } from './media-retention-fixture'
import { reserveRetentionInheritanceReport, expectedRetentionInheritedTargets,
  retentionInheritanceCaptureNow } from './media-retention-inheritance-fixture'
import { assertRetentionRaceSnapshot, boundedRetention, closeRetentionRaceClients, expectedRetentionClaim,
  openRetentionRaceClient, settleRetention, waitRetentionBlocker, withRetentionClaim,
  type RetentionRaceSnapshot } from './media-retention-race-support'

describe('PG上传到期认领与下架捕获真实锁竞争', () => {
  for (const first of ['retention', 'capture'] as const) {
    it(`${first}先提交决定上传live责任，不丢失待物理清理键`, async () => {
      const f = await setupMediaRetentionFixture('postgres')
      const clients: Array<Awaited<ReturnType<typeof openRetentionRaceClient>>> = []
      const running: Array<ReturnType<typeof settleRetention>> = []
      try {
        const source = { id: f.ids.upload, userId: f.ids.owner, key: f.keys.upload, hash: null }
        // 必须在来源仍live时reserve；不能沿自动先claim夹具伪造交错。
        const reserved = await reserveRetentionInheritanceReport(f, source, f.before, null)
        expect(reserved.operation.source_upload_expired_at).toBeNull()
        const before = reserved.expectedBefore
        await assertRetentionRaceSnapshot(f, before, Object.values(f.keys))
        const claimCommand = { uploadId: source.id, eligibleBefore: f.uploadBefore, now: f.now }
        const captureCommand = { operationId: reserved.operation.id, sha256: null, now: retentionInheritanceCaptureNow }
        const donor = expectedRetentionClaim(source, f.now)
        const operation = { ...reserved.operation, status: 'prepared', prepared_at: retentionInheritanceCaptureNow }
        const targets = expectedRetentionInheritedTargets(source.key).map(row => row.kind === 'upload'
          ? { ...row, captured_live: first === 'retention' ? 0 : 1 } : row)
        clients.push(await openRetentionRaceClient(f.h.pool!, true))
        clients.push(await openRetentionRaceClient(f.h.pool!))
        const [a, b] = clients
        expect(a.pid).not.toBe(b.pid)
        const retention = createPostgresMediaRetentionUploadStore(first === 'retention' ? a.pool : b.pool)
        const capture = createPostgresMediaCleanupCaptureStore(first === 'capture' ? a.pool : b.pool)
        const firstTask = settleRetention<unknown>(first === 'retention'
          ? retention.claimUpload(claimCommand) : capture.captureReport(captureCommand))
        running.push(firstTask)
        await boundedRetention(Promise.race([a.reached, firstTask.then(result => {
          if (result.status === 'rejected') throw result.reason
          throw new Error('First transaction missed real COMMIT gate')
        })]))
        expect(a.ended()).toBeNull()
        expect(a.releases()).toBe(0)
        const secondTask = settleRetention<unknown>(first === 'retention'
          ? capture.captureReport(captureCommand) : retention.claimUpload(claimCommand))
        running.push(secondTask)
        const blockers = await waitRetentionBlocker(f.h.pool!, a.pid, b.pid, secondTask)
        expect(blockers).toContain(a.pid)
        expect(b.ended()).toBeNull()
        await assertRetentionRaceSnapshot(f, before, Object.values(f.keys))
        a.releaseGate()
        const firstResult = await boundedRetention(firstTask), secondResult = await boundedRetention(secondTask)
        const captured = { status: 'fulfilled', value: { kind: 'prepared', operation, targets } }
        let base = before
        if (first === 'retention') {
          expect(firstResult).toEqual({ status: 'fulfilled', value: { kind: 'prepared', ...donor } })
          expect(secondResult).toEqual(captured)
          base = withRetentionClaim(before, donor)
        } else {
          expect(firstResult).toEqual(captured)
          expect(secondResult).toEqual({ status: 'fulfilled', value: { kind: 'ineligible' } })
        }
        // 期望只由赛前字面值及预设first分支产生，不读取实际返回补业务字段。
        const expected: RetentionRaceSnapshot = { ...base,
          media_cleanup_operations: base.media_cleanup_operations.map(row => row.id === operation.id ? operation : row),
          media_cleanup_targets: [...base.media_cleanup_targets, ...targets.map(row => ({ ...row }))],
          generations: base.generations.map(row => row.id === f.ids.generation
            ? { ...row, removed_at: retentionInheritanceCaptureNow, updated_at: retentionInheritanceCaptureNow } : row),
          uploads: base.uploads.map(row => row.id === source.id ? { ...row,
            expired_at: first === 'retention' ? f.now : retentionInheritanceCaptureNow } : row),
        }
        await assertRetentionRaceSnapshot(f, expected, Object.values(f.keys))
        for (const client of clients) {
          expect(client.ended()).toBe('COMMIT')
          expect(client.releases()).toBe(1)
        }
        process.stdout.write(`retention capture evidence ${JSON.stringify({ first, holder: a.pid,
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
