import { expect, it } from 'vitest'
import { ReceiptConflict } from '../../src/server/generations/submission-store'
import { createPostgresGenerationSubmissionStore } from '../../src/server/platform/database/postgres-generation-submission-store'
import { createPostgresSubmissionReceiptStore } from '../../src/server/platform/database/postgres-submission-receipt-store'
import { initialPlan, setupInitialSubmission } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { boundedRetention, closeRetentionRaceClients, openRetentionRaceClient,
  settleRetention, waitRetentionBlocker } from './media-retention-race-support'

type Client = Awaited<ReturnType<typeof openRetentionRaceClient>>
const now = '2035-06-03T00:00:00.000Z'
const meta = '{ "unicode":"图😀", "signed":"fake" }\n'

/** 真实COMMIT门为成功条件，任务提前返回或拒绝必须立即暴露。 */
async function atCommit(client: Client, task: Promise<PromiseSettledResult<unknown>>) {
  await boundedRetention(Promise.race([client.reached, task.then(result => {
    if (result.status === 'rejected') throw result.reason
    throw new Error('Receipt completed before actual COMMIT gate')
  })]))
}

for (const scene of [false, true]) for (const different of [false, true])
  it(`PG ${scene ? 'scene' : 'single'}并发${different ? '异' : '同'}收据唯一事实且独立账户进展`, async () => {
    const h = await setupInitialSubmission('postgres', scene)
    const clients: Client[] = []
    const running: Array<Promise<PromiseSettledResult<unknown>>> = []
    try {
      const plan = initialPlan(scene)
      const otherPlan = { ...plan, generation_id: 'other-generation', user_id: 'other', plan_id: 'other-plan',
        idempotency_key: scene ? 'other-generation:scene' : null }
      const initial = createPostgresGenerationSubmissionStore(h.pool!)
      for (const source of [plan, otherPlan]) {
        expect((await initial.prepare(source)).kind).toBe('prepared')
        expect((await initial.claim({ generation_id: source.generation_id, stage: source.stage, plan_id: source.plan_id,
          claim_token: `token:${source.user_id}`, now: source.now })).kind).toBe('claimed')
      }
      const row = (source: typeof plan, accepted = false) => {
        const { now: created_at, ...fields } = source
        return { ...fields, phase: accepted ? 'accepted' : 'inflight', claim_token: `token:${source.user_id}`,
          request_id: accepted ? `remote:${source.user_id}` : null, result_meta: accepted ? meta : null,
          accepted_at: accepted ? now : null, retired_at: null, scene_cost_cents: null, created_at, updated_at: accepted ? now : created_at }
      }
      const snapshot = async () => ({ ...await recoveryStoreSnapshot(h), generation_submissions:
        await h.database.query('SELECT * FROM generation_submissions ORDER BY generation_id,stage') })
      const before = await snapshot()
      expect(Object.keys(before)).toHaveLength(18)
      expect(before.generation_submissions).toEqual([row(plan), row(otherPlan)])
      const command = { generationId: plan.generation_id, stage: plan.stage, planId: plan.plan_id,
        claimToken: 'token:owner', requestId: 'remote:owner', resultMeta: meta, now }
      clients.push(await openRetentionRaceClient(h.pool!, true), await openRetentionRaceClient(h.pool!), await openRetentionRaceClient(h.pool!))
      const [first, second, independent] = clients
      expect(new Set(clients.map(client => client.pid)).size).toBe(3)
      const firstTask = settleRetention(createPostgresSubmissionReceiptStore(first.pool).recordReceipt(command))
      running.push(firstTask)
      await atCommit(first, firstTask)
      const secondTask = settleRetention(createPostgresSubmissionReceiptStore(second.pool)
        .recordReceipt({ ...command, requestId: different ? 'conflicting-remote' : command.requestId }))
      running.push(secondTask)
      expect(await waitRetentionBlocker(h.pool!, first.pid, second.pid, secondTask)).toContain(first.pid)
      const third = settleRetention(createPostgresSubmissionReceiptStore(independent.pool).recordReceipt({ ...command,
        generationId: otherPlan.generation_id, planId: otherPlan.plan_id, claimToken: 'token:other', requestId: 'remote:other' }))
      running.push(third)
      expect(await boundedRetention(third)).toEqual({ status: 'fulfilled', value: { kind: 'recorded' } })
      expect(independent.ended()).toBe('COMMIT')
      expect(first.ended()).toBeNull()
      expect(await snapshot()).toEqual({ ...before, generation_submissions: [row(plan), row(otherPlan, true)] })
      expect(await waitRetentionBlocker(h.pool!, first.pid, second.pid, secondTask)).toContain(first.pid)
      first.releaseGate()
      expect(await boundedRetention(firstTask)).toEqual({ status: 'fulfilled', value: { kind: 'recorded' } })
      const loser = await boundedRetention(secondTask)
      if (different) {
        expect(loser.status).toBe('rejected')
        if (loser.status !== 'rejected') throw new Error('Conflicting receipt unexpectedly succeeded')
        expect(loser.reason).toBeInstanceOf(ReceiptConflict)
        expect(second.ended()).toBe('ROLLBACK')
      } else {
        expect(loser).toEqual({ status: 'fulfilled', value: { kind: 'existing' } })
        expect(second.ended()).toBe('COMMIT')
      }
      expect(first.ended()).toBe('COMMIT')
      const after = { ...before, generation_submissions: [row(plan, true), row(otherPlan, true)] }
      expect(await snapshot()).toEqual(after)
      expect(await createPostgresSubmissionReceiptStore(h.pool!).recordReceipt({ ...command, now: '2035-06-04' })).toEqual({ kind: 'existing' })
      expect(await snapshot()).toEqual(after)
      for (const userId of ['owner', 'other']) expect(await h.read({ userId, orderId: 'missing',
        generationId: userId === 'owner' ? 'generation' : 'other-generation' }))
        .toMatchObject({ balance: 10, ledger: 10, grants: 10, generation: 'queued' })
    } finally {
      for (const client of clients) client.releaseGate()
      await Promise.allSettled(running)
      try { await closeRetentionRaceClients(clients) } finally { await h.close() }
    }
  })
