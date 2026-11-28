import { describe, expect, it } from 'vitest'
import { createPostgresMediaRetentionOutputStore } from '../../src/server/platform/database/postgres-media-retention-output-store'
import { createPostgresMediaCleanupCaptureStore } from '../../src/server/platform/database/postgres-media-cleanup-capture-store'
import { setupMediaRetentionOutputFixture, expectedRetentionOutputPlan, withRetentionOutputClaim } from './media-retention-output-fixture'
import { reserveRetentionInheritanceReport, retentionInheritanceCaptureNow } from './media-retention-inheritance-fixture'
import { expectedRetentionOutputCapture, expectedRetentionOutputInheritedTargets } from './media-retention-output-inheritance-fixture'
import { assertRetentionRaceSnapshot, boundedRetention, closeRetentionRaceClients, openRetentionRaceClient,
  settleRetention, waitRetentionBlocker } from './media-retention-race-support'

/** 到门必须由真实COMMIT触发；提前结束的任务不能冒充持锁状态。 */
async function reachGate(reached: Promise<void>, task: ReturnType<typeof settleRetention>) {
  await boundedRetention(Promise.race([reached, task.then(result => {
    if (result.status === 'rejected') throw result.reason
    throw new Error('Transaction ended before actual inheritance race COMMIT gate')
  })]))
}

/** 验证真实串行结果，不将完整双键竞争冒称NULL补键分支或R2实证。 */
describe('PG成片首次认领与下架捕获双向竞争', () => {
  for (const first of ['output', 'capture'] as const) it(`${first}先提交，实际gen阻塞与第三独立COMMIT`, async () => {
    const f = await setupMediaRetentionOutputFixture('postgres', 'known-hash')
    const clients: Array<Awaited<ReturnType<typeof openRetentionRaceClient>>> = []
    const running: Array<ReturnType<typeof settleRetention>> = []
    try {
      // B实际reserve时A尚不存在，避免已认领fixture把首次竞争变成existing旁路。
      const reserved = await reserveRetentionInheritanceReport(f,
        { id: f.ids.upload, userId: f.ids.owner, key: f.keys.upload, hash: 'known-hash' }, f.before, null)
      expect(reserved.expectedBefore.media_cleanup_operations).toEqual([reserved.operation])
      const captureCommand = { operationId: reserved.operation.id, sha256: 'known-hash', now: retentionInheritanceCaptureNow }
      const targets = expectedRetentionOutputInheritedTargets()
      const captureResult = { kind: 'prepared', operation: { ...reserved.operation,
        status: 'prepared', prepared_at: captureCommand.now }, targets }
      // 第三来源已有真实扣费；processing仅是明确历史起点，完成调用真实领域能力。
      const otherOutput = 'outputs/other/independent-inheritance.mp4', completedAt = '2035-01-02T00:00:00.000Z'
      await f.h.database.execute("UPDATE generations SET status='processing' WHERE id='other-source'")
      expect(await f.native.completion.complete({ generationId: f.ids.otherGeneration, userId: f.ids.otherOwner,
        outputKey: otherOutput, costCents: 7, now: completedAt })).toBe(true)
      f.present.add(otherOutput)
      const keys = [...Object.values(f.keys), otherOutput]
      const before = { ...reserved.expectedBefore, generations: reserved.expectedBefore.generations.map(row => row.id === f.ids.otherGeneration
        ? { ...row, status: 'succeeded', output_r2_key: otherOutput, provider_cost_cents: 7,
          completed_at: completedAt, updated_at: completedAt } : row) }
      await assertRetentionRaceSnapshot(f, before, keys)
      const otherCommand = { generationId: f.ids.otherGeneration, eligibleBefore: f.outputBefore, now: '2035-02-13T00:00:00.000Z' }
      const otherPlan = expectedRetentionOutputPlan({ id: f.ids.otherGeneration, userId: f.ids.otherOwner,
        uploadId: f.ids.otherUpload, outputKey: otherOutput, posterKey: null, hash: null }, otherCommand.now)
      clients.push(await openRetentionRaceClient(f.h.pool!, first === 'output'))
      clients.push(await openRetentionRaceClient(f.h.pool!, first === 'capture'))
      clients.push(await openRetentionRaceClient(f.h.pool!))
      const [output, capture, independent] = clients
      expect(new Set(clients.map(client => client.pid)).size).toBe(3)
      const outputStore = createPostgresMediaRetentionOutputStore(output.pool)
      const captureStore = createPostgresMediaCleanupCaptureStore(capture.pool)
      let outputTask: ReturnType<typeof settleRetention>, captureTask: ReturnType<typeof settleRetention>
      if (first === 'output') {
        outputTask = settleRetention(outputStore.claimOutput(f.command))
        running.push(outputTask)
        await reachGate(output.reached, outputTask)
        captureTask = settleRetention(captureStore.captureReport(captureCommand))
        running.push(captureTask)
      } else {
        captureTask = settleRetention(captureStore.captureReport(captureCommand))
        running.push(captureTask)
        await reachGate(capture.reached, captureTask)
        outputTask = settleRetention(outputStore.claimOutput(f.command))
        running.push(outputTask)
      }
      const holder = first === 'output' ? output : capture
      const waiter = first === 'output' ? capture : output
      const waiterTask = first === 'output' ? captureTask : outputTask
      const blockers = await waitRetentionBlocker(f.h.pool!, holder.pid, waiter.pid, waiterTask)
      expect(blockers).toContain(holder.pid)
      // A/B操作ID不同；直接观测等待者实际执行gen FOR UPDATE，不能猜测同op或upload等待。
      const activity = (await f.h.pool!.query<{ query: string; wait_event_type: string }>(
        'SELECT query,wait_event_type FROM pg_stat_activity WHERE pid=$1', [waiter.pid])).rows[0]!
      expect(activity.wait_event_type).toBe('Lock')
      expect(activity.query).toMatch(/SELECT (?:g\.)?id FROM generations/)
      expect(activity.query).toContain('FOR UPDATE')
      const thirdTask = settleRetention(createPostgresMediaRetentionOutputStore(independent.pool).claimOutput(otherCommand))
      running.push(thirdTask)
      expect(await boundedRetention(thirdTask)).toEqual({ status: 'fulfilled', value: { kind: 'prepared', ...otherPlan } })
      expect(independent.ended()).toBe('COMMIT')
      expect(independent.releases()).toBe(1)
      for (const client of [holder, waiter]) {
        expect(client.ended()).toBeNull()
        expect(client.releases()).toBe(0)
      }
      const thirdOnly = withRetentionOutputClaim(before, otherPlan)
      await assertRetentionRaceSnapshot(f, thirdOnly, keys)
      const stillBlocked = await waitRetentionBlocker(f.h.pool!, holder.pid, waiter.pid, waiterTask)
      expect(stillBlocked).toContain(holder.pid)
      const stillActivity = (await f.h.pool!.query<{ query: string; wait_event_type: string }>(
        'SELECT query,wait_event_type FROM pg_stat_activity WHERE pid=$1', [waiter.pid])).rows[0]!
      expect(stillActivity.wait_event_type).toBe('Lock')
      expect(stillActivity.query).toBe(activity.query)
      holder.releaseGate()
      expect(await boundedRetention(outputTask)).toEqual({ status: 'fulfilled', value: first === 'output'
        ? { kind: 'prepared', ...f.plan } : { kind: 'ineligible' } })
      expect(await boundedRetention(captureTask)).toEqual({ status: 'fulfilled', value: captureResult })
      const claimed = first === 'output' ? withRetentionOutputClaim(thirdOnly, f.plan) : thirdOnly
      const expected = expectedRetentionOutputCapture({ ...f, operation: reserved.operation, captureCommand }, claimed, targets)
      await assertRetentionRaceSnapshot(f, expected, keys)
      for (const client of clients) {
        expect(client.ended()).toBe('COMMIT')
        expect(client.releases()).toBe(1)
      }
      expect(await createPostgresMediaCleanupCaptureStore(f.h.pool!).captureReport({ ...captureCommand,
        sha256: 'later-ignored', now: '2036-01-01T00:00:00.000Z' })).toEqual({ ...captureResult, kind: 'existing' })
      if (first === 'output') expect(await createPostgresMediaRetentionOutputStore(f.h.pool!).claimOutput({ ...f.command,
        now: '2036-01-01T00:00:00.000Z', eligibleBefore: '2000-01-01T00:00:00.000Z' })).toEqual({ kind: 'existing', ...f.plan })
      await assertRetentionRaceSnapshot(f, expected, keys)
      process.stdout.write(`output inheritance race evidence ${JSON.stringify({ first, holder: holder.pid, waiter: waiter.pid,
        independent: independent.pid, blockers, stillBlocked, generationLockQuery: activity.query,
        thirdCommittedBeforeHolderRelease: true, ends: clients.map(client => client.ended()),
        releases: clients.map(client => client.releases()) })}\n`)
    } finally {
      for (const client of clients) client.releaseGate()
      await Promise.allSettled(running)
      try { await closeRetentionRaceClients(clients) } finally { await f.h.close() }
    }
  })
})
