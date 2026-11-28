import { describe, expect, it } from 'vitest'
import { deletedEmailHash } from '../../src/server/auth'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { createPostgresMediaRetentionOutputStore } from '../../src/server/platform/database/postgres-media-retention-output-store'
import { setupMediaRetentionOutputFixture, expectedRetentionOutputPlan, withRetentionOutputClaim } from './media-retention-output-fixture'
import { seedDeletionIdentity, expectedDeletion, deletionSnapshot } from './media-retention-deletion-support'
import { assertRetentionRaceSnapshot, boundedRetention, closeRetentionRaceClients, openRetentionRaceClient,
  settleRetention, waitRetentionBlocker } from './media-retention-race-support'

type RaceClient = Awaited<ReturnType<typeof openRetentionRaceClient>>

/** 仅在真实upload锁返回后、取得generation锁前停住，保留原SQL、参数、结果和driver错误。 */
async function pauseDeletionAfterUploads(race: RaceClient) {
  const client = await race.pool.connect()
  let releaseGate: () => void = () => {}, entered: () => void = () => {}
  let uploadsReturned = false, paused = false
  const gate = new Promise<void>(resolve => { releaseGate = resolve })
  const reached = new Promise<void>(resolve => { entered = resolve })
  const proxy = new Proxy(client, { get(target, key) {
    if (key === 'query') return async (sql: string, parameters?: unknown[]) => {
      if (sql === 'SELECT id FROM generations WHERE user_id=$1 ORDER BY id FOR UPDATE' && !paused) {
        if (!uploadsReturned) throw new Error('Deletion reached generation lock before actual upload locks returned')
        paused = true
        entered()
        await gate
      }
      const result = await target.query(sql, parameters)
      if (sql === 'SELECT id FROM uploads WHERE user_id=$1 ORDER BY id FOR UPDATE') uploadsReturned = true
      return result
    }
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  return { pool: { connect: async () => proxy }, reached, releaseGate, uploadsReturned: () => uploadsReturned }
}

/** 任务提前结束不能冒充到门，计时只限制失败等待。 */
async function reachGate(reached: Promise<void>, task: ReturnType<typeof settleRetention>) {
  await boundedRetention(Promise.race([reached, task.then(result => {
    if (result.status === 'rejected') throw result.reason
    throw new Error('Actual transaction completed before required gate')
  })]))
}

describe('PG注销与成片到期认领两提交顺序及只读上传进展', () => {
  for (const first of ['deletion', 'output'] as const) it(`${first}先提交，独立第三成片真实COMMIT且责任不丢`, async () => {
    const f = await setupMediaRetentionOutputFixture('postgres', 'known-hash')
    const clients: RaceClient[] = []
    const running: Array<ReturnType<typeof settleRetention>> = []
    let deletionGate: Awaited<ReturnType<typeof pauseDeletionAfterUploads>> | undefined
    try {
      const identityBefore = await seedDeletionIdentity(f)
      for (const userId of [f.ids.owner, f.ids.otherOwner]) {
        expect(identityBefore.sessions.filter(row => row.user_id === userId)).toHaveLength(1)
        expect(identityBefore.email_outbox.filter(row => row.user_id === userId)).toHaveLength(1)
      }
      // 第三来源由实际完成能力写回；processing只是明确历史起点，不伪造金融流水。
      const otherOutput = 'outputs/other/independent.mp4', completedAt = '2035-01-02T00:00:00.000Z'
      await f.h.database.execute("UPDATE generations SET status='processing' WHERE id='other-source'")
      expect(await f.native.completion.complete({ generationId: f.ids.otherGeneration, userId: f.ids.otherOwner,
        outputKey: otherOutput, costCents: 7, now: completedAt })).toBe(true)
      f.present.add(otherOutput)
      const keys = [...Object.values(f.keys), otherOutput]
      const before = { ...identityBefore, generations: identityBefore.generations.map(row => row.id === f.ids.otherGeneration
        ? { ...row, status: 'succeeded', output_r2_key: otherOutput, provider_cost_cents: 7,
          completed_at: completedAt, updated_at: completedAt } : row) }
      await assertRetentionRaceSnapshot(f, before, keys)
      // 真实预检事务在比赛前结束，不拿预检读结果模拟注销提交。
      const identity = await createPostgresAccountDeletionStore(f.h.pool!).preflight(f.ids.owner)
      expect(identity).toEqual({ id: f.ids.owner, email: 'owner@example.com',
        google_sub: 'retention-google-owner', status: 'active' })
      const deletedAt = '2035-02-11T12:00:00.000Z'
      const hash = await deletedEmailHash({ SESSION_SECRET: 'retention-output-deletion-secret' }, identity.email)
      const deletionCommand = { expected: identity, emailHash: hash, now: deletedAt }
      const otherCommand = { generationId: f.ids.otherGeneration,
        eligibleBefore: f.outputBefore, now: '2035-02-12T00:00:00.000Z' }
      const otherPlan = expectedRetentionOutputPlan({ id: f.ids.otherGeneration, userId: f.ids.otherOwner,
        outputKey: otherOutput, posterKey: null, uploadId: f.ids.otherUpload, hash: null }, otherCommand.now)
      clients.push(await openRetentionRaceClient(f.h.pool!, first === 'output'))
      clients.push(await openRetentionRaceClient(f.h.pool!, first === 'deletion'))
      clients.push(await openRetentionRaceClient(f.h.pool!))
      const [output, deletion, independent] = clients
      expect(new Set(clients.map(client => client.pid)).size).toBe(3)
      if (first === 'output') deletionGate = await pauseDeletionAfterUploads(deletion)
      const deletionStore = createPostgresAccountDeletionStore(deletionGate?.pool ?? deletion.pool)
      const outputStore = createPostgresMediaRetentionOutputStore(output.pool)
      const deletionTask = settleRetention(deletionStore.commit(deletionCommand))
      running.push(deletionTask)
      let outputTask: ReturnType<typeof settleRetention>
      if (first === 'deletion') {
        await reachGate(deletion.reached, deletionTask)
        outputTask = settleRetention(outputStore.claimOutput(f.command))
        running.push(outputTask)
      } else {
        await reachGate(deletionGate!.reached, deletionTask)
        expect(deletionGate!.uploadsReturned()).toBe(true)
        expect(deletion.ended()).toBeNull()
        // 此时upload真锁已持有；actual output必须完成普通JOIN并到达自身COMMIT门。
        outputTask = settleRetention(outputStore.claimOutput(f.command))
        running.push(outputTask)
        await reachGate(output.reached, outputTask)
        expect(output.ended()).toBeNull()
        deletionGate!.releaseGate()
      }
      const holder = first === 'deletion' ? deletion : output
      const waiter = first === 'deletion' ? output : deletion
      const waiterTask = first === 'deletion' ? outputTask : deletionTask
      const blockers = await waitRetentionBlocker(f.h.pool!, holder.pid, waiter.pid, waiterTask)
      expect(blockers).toContain(holder.pid)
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
      // 第三提交之后仍必须看见指定等待，不能把提前完成误认为等待成立。
      const stillBlocked = await waitRetentionBlocker(f.h.pool!, holder.pid, waiter.pid, waiterTask)
      expect(stillBlocked).toContain(holder.pid)
      holder.releaseGate()
      expect(await boundedRetention(deletionTask)).toEqual({ status: 'fulfilled', value: undefined })
      expect(await boundedRetention(outputTask)).toEqual({ status: 'fulfilled', value: first === 'deletion'
        ? { kind: 'ineligible' } : { kind: 'prepared', ...f.plan } })
      const claimed = first === 'output' ? withRetentionOutputClaim(thirdOnly, f.plan) : thirdOnly
      const expected = expectedDeletion(claimed, f.ids.owner, hash, deletedAt)
      const observed = { ...f, snapshot: () => deletionSnapshot(f) }
      await assertRetentionRaceSnapshot(observed, expected, keys)
      for (const client of clients) {
        expect(client.ended()).toBe('COMMIT')
        expect(client.releases()).toBe(1)
      }
      if (first === 'output') {
        expect(await createPostgresMediaRetentionOutputStore(f.h.pool!).claimOutput({ ...f.command,
          now: '2036-01-01T00:00:00.000Z', eligibleBefore: '2000-01-01T00:00:00.000Z' }))
          .toEqual({ kind: 'existing', ...f.plan })
        await assertRetentionRaceSnapshot(observed, expected, keys)
      }
      process.stdout.write(`output deletion evidence ${JSON.stringify({ first, holder: holder.pid, waiter: waiter.pid,
        independent: independent.pid, blockers, stillBlocked, thirdCommittedBeforeHolderRelease: true,
        uploadLocksReturnedBeforeOutputGate: deletionGate?.uploadsReturned() ?? null,
        ends: clients.map(client => client.ended()), releases: clients.map(client => client.releases()) })}\n`)
    } finally {
      deletionGate?.releaseGate()
      for (const client of clients) client.releaseGate()
      await Promise.allSettled(running)
      try { await closeRetentionRaceClients(clients) } finally { await f.h.close() }
    }
  })
})
