import { describe, expect, it } from 'vitest'
import { executeMediaRetention } from '../../src/server/media-retention-executor'
import { executeMediaCleanup } from '../../src/server/media-cleanup-executor'
import { createPostgresMediaRetentionFinishStore } from '../../src/server/platform/database/postgres-media-retention-finish-store'
import { createPostgresMediaCleanupFinishStore } from '../../src/server/platform/database/postgres-media-cleanup-finish-store'
import { createPostgresMediaRetentionOutputStore } from '../../src/server/platform/database/postgres-media-retention-output-store'
import { expectedRetentionOutputPlan, withRetentionOutputClaim } from './media-retention-output-fixture'
import { setupRecoveryFixture, captureRecoveryB, expectedRecoveryFinish, expectedRecoveryBResult,
  recoveryKeys, recoveryNow, secondRecoveryNow } from './media-retention-executor-recovery-contract'
import { assertRetentionRaceSnapshot, boundedRetention, closeRetentionRaceClients,
  openRetentionRaceClient, settleRetention, waitRetentionBlocker } from './media-retention-race-support'

/** 真实COMMIT门到达以前，任务结束或拒绝都不能冒充持锁窗口。 */
async function reachGate(reached: Promise<void>, task: ReturnType<typeof settleRetention>) {
  await boundedRetention(Promise.race([reached, task.then(result => {
    if (result.status === 'rejected') throw result.reason
    throw new Error('Finish ended before actual COMMIT gate')
  })]))
}

/** 两操作id不同；只有实际同gen来源锁及指定PID依赖才能证明竞争。 */
describe('PG到期与下架收尾真实来源锁竞争', () => {
  for (const first of ['A', 'B'] as const) it(`${first}先提交，独立事务仍能COMMIT`, async () => {
    const f = await setupRecoveryFixture('postgres')
    const clients: Array<Awaited<ReturnType<typeof openRetentionRaceClient>>> = []
    const running: Array<ReturnType<typeof settleRetention>> = []
    try {
      const otherOutput = 'outputs/other/independent-finish.mp4', completedAt = '2035-01-02T00:00:00.000Z'
      // 第三来源沿真实扣费种子与真实完成，非手造账务或fake claim。
      await f.h.database.execute("UPDATE generations SET status='processing' WHERE id='other-source'")
      expect(await f.native.completion.complete({ generationId: f.ids.otherGeneration, userId: f.ids.otherOwner,
        outputKey: otherOutput, costCents: 7, now: completedAt })).toBe(true)
      f.present.add(otherOutput)
      const before = { ...f.before, generations: f.before.generations.map(row => row.id === f.ids.otherGeneration
        ? { ...row, status: 'succeeded', output_r2_key: otherOutput, provider_cost_cents: 7,
          completed_at: completedAt, updated_at: completedAt } : row) }
      await assertRetentionRaceSnapshot(f, before, [...Object.values(f.keys), otherOutput])
      const captured = await captureRecoveryB(f, before)
      await assertRetentionRaceSnapshot(f, captured, [...Object.values(f.keys), otherOutput])
      const otherCommand = { generationId: f.ids.otherGeneration, eligibleBefore: f.outputBefore,
        now: '2035-02-13T00:00:00.000Z' }
      const otherPlan = expectedRetentionOutputPlan({ id: f.ids.otherGeneration, userId: f.ids.otherOwner,
        uploadId: f.ids.otherUpload, outputKey: otherOutput, posterKey: null, hash: null }, otherCommand.now)
      clients.push(await openRetentionRaceClient(f.h.pool!, first === 'A'))
      clients.push(await openRetentionRaceClient(f.h.pool!, first === 'B'))
      clients.push(await openRetentionRaceClient(f.h.pool!))
      const [a, b, independent] = clients
      expect(new Set(clients.map(client => client.pid)).size).toBe(3)
      const aStore = createPostgresMediaRetentionFinishStore(a.pool)
      const bStore = createPostgresMediaCleanupFinishStore(b.pool)
      const startA = () => settleRetention(executeMediaRetention({ query: f.cleanup.query, finish: aStore,
        objects: f.storage }, f.donor.operation.id, recoveryNow))
      const startB = () => settleRetention(executeMediaCleanup({ ...f.cleanup, finish: bStore,
        objects: f.storage }, f.operation.id, secondRecoveryNow))
      let aTask: ReturnType<typeof startA>, bTask: ReturnType<typeof startB>
      if (first === 'A') {
        aTask = startA()
        running.push(aTask)
        await reachGate(a.reached, aTask)
        bTask = startB()
        running.push(bTask)
      } else {
        bTask = startB()
        running.push(bTask)
        await reachGate(b.reached, bTask)
        aTask = startA()
        running.push(aTask)
      }
      const holder = first === 'A' ? a : b, waiter = first === 'A' ? b : a
      const waiterTask = first === 'A' ? bTask : aTask
      const blockers = await waitRetentionBlocker(f.h.pool!, holder.pid, waiter.pid, waiterTask)
      expect(blockers).toContain(holder.pid)
      const activity = (await f.h.pool!.query<{ query: string; wait_event_type: string }>(
        'SELECT query,wait_event_type FROM pg_stat_activity WHERE pid=$1', [waiter.pid])).rows[0]!
      expect(activity.wait_event_type).toBe('Lock')
      expect(activity.query).toMatch(/SELECT (?:g\.)?id FROM generations/)
      expect(activity.query).toContain('FOR UPDATE')
      // 两个执行器已真实删对象再进入收尾；未提交的metadata不应污染独立可见快照。
      const deleted = [f.keys.output, f.keys.poster, f.keys.upload]
      const keys = [...recoveryKeys(f, deleted), otherOutput]
      await assertRetentionRaceSnapshot(f, captured, keys)
      const thirdTask = settleRetention(createPostgresMediaRetentionOutputStore(independent.pool).claimOutput(otherCommand))
      running.push(thirdTask)
      expect(await boundedRetention(thirdTask)).toEqual({ status: 'fulfilled', value: { kind: 'prepared', ...otherPlan } })
      expect(independent.ended()).toBe('COMMIT')
      expect(independent.releases()).toBe(1)
      const thirdOnly = withRetentionOutputClaim(captured, otherPlan)
      await assertRetentionRaceSnapshot(f, thirdOnly, keys)
      const stillBlocked = await waitRetentionBlocker(f.h.pool!, holder.pid, waiter.pid, waiterTask)
      expect(stillBlocked).toContain(holder.pid)
      const stillActivity = (await f.h.pool!.query<{ query: string; wait_event_type: string }>(
        'SELECT query,wait_event_type FROM pg_stat_activity WHERE pid=$1', [waiter.pid])).rows[0]!
      expect(stillActivity.wait_event_type).toBe('Lock')
      expect(stillActivity.query).toBe(activity.query)
      for (const client of [holder, waiter]) {
        expect(client.ended()).toBeNull()
        expect(client.releases()).toBe(0)
      }
      holder.releaseGate()
      expect(await boundedRetention(aTask)).toEqual({ status: 'fulfilled', value: { kind: 'completed',
        operation: { ...f.donor.operation, status: 'completed', completed_at: recoveryNow } } })
      const bResult = expectedRecoveryBResult(f, secondRecoveryNow)
      expect(await boundedRetention(bTask)).toEqual({ status: 'fulfilled', value: bResult })
      const afterFirst = expectedRecoveryFinish(f, thirdOnly, first, first === 'A' ? recoveryNow : secondRecoveryNow)
      const done = expectedRecoveryFinish(f, afterFirst, first === 'A' ? 'B' : 'A', first === 'A' ? secondRecoveryNow : recoveryNow)
      await assertRetentionRaceSnapshot(f, done, keys)
      for (const client of clients) {
        expect(client.ended()).toBe('COMMIT')
        expect(client.releases()).toBe(1)
      }
      const attempts = [...f.objects.attempts]
      expect(attempts.filter(key => key === f.keys.output)).toHaveLength(2)
      expect(attempts.filter(key => key === f.keys.poster)).toHaveLength(2)
      expect(attempts.filter(key => key === f.keys.upload)).toHaveLength(1)
      expect(await executeMediaRetention({ query: f.cleanup.query, finish: f.finish, objects: f.storage },
        f.donor.operation.id, '2036-01-01T00:00:00.000Z')).toEqual({ kind: 'existing', operation: {
        ...f.donor.operation, status: 'completed', completed_at: recoveryNow } })
      expect(await executeMediaCleanup({ ...f.cleanup, objects: f.storage }, f.operation.id, '2036-01-01T00:00:00.000Z'))
        .toEqual({ kind: 'existing', operation: bResult.operation, report: bResult.report })
      expect(f.objects.attempts).toEqual(attempts)
      await assertRetentionRaceSnapshot(f, done, keys)
      process.stdout.write(`retention finish race evidence ${JSON.stringify({ first, holder: holder.pid, waiter: waiter.pid,
        independent: independent.pid, blockers, stillBlocked, generationLockQuery: activity.query,
        thirdCommittedBeforeRelease: true, ends: clients.map(client => client.ended()),
        releases: clients.map(client => client.releases()) })}\n`)
    } finally {
      for (const client of clients) client.releaseGate()
      await Promise.allSettled(running)
      try { await closeRetentionRaceClients(clients) } finally { await f.h.close() }
    }
  })
})
