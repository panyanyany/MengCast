import { expect, it } from 'vitest'
import { createPostgresGenerationStartStore } from '../../src/server/platform/database/postgres-generation-start-store'
import { createPostgresGenerationSubmissionStore } from '../../src/server/platform/database/postgres-generation-submission-store'
import type { InitialSubmissionPlan } from '../../src/server/generations/submission-store'
import { initialPlan, setupInitialSubmission } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { boundedRetention, closeRetentionRaceClients, openRetentionRaceClient,
  settleRetention, waitRetentionBlocker } from './media-retention-race-support'

type Client = Awaited<ReturnType<typeof openRetentionRaceClient>>
type Harness = Awaited<ReturnType<typeof setupInitialSubmission>>
const claimedAt = '2035-06-02T00:00:00.000Z'

/** 期望全部来自已知输入；start同时改变任务与计划，账务及其它表保持完整。 */
function row(plan: InitialSubmissionPlan, token: string | null = null) {
  const { now, ...fields } = plan
  return { ...fields, phase: token === null ? 'prepared' : 'inflight', claim_token: token,
    request_id: null, result_meta: null, accepted_at: null, retired_at: null, scene_cost_cents: null,
    created_at: now, updated_at: token === null ? now : claimedAt }
}
async function snapshot(h: Harness): Promise<Record<string, Record<string, unknown>[]>> {
  return { ...await recoveryStoreSnapshot(h), generation_submissions:
    await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage') }
}
/** 任务若提前退出明确失败，不能把已拒绝Promise误认作到达事务门。 */
async function atCommit(client: Client, task: Promise<PromiseSettledResult<unknown>>) {
  await boundedRetention(Promise.race([client.reached, task.then(result => {
    if (result.status === 'rejected') throw result.reason
    throw new Error('Submission completed before actual COMMIT gate')
  })]))
}

for (const scene of [false, true]) it(`PG ${scene ? 'scene' : 'single'}双start仅一赢家，同token不重领且独立账号真实提交`, async () => {
  const h = await setupInitialSubmission('postgres', scene)
  const clients: Client[] = []
  const running: Array<Promise<PromiseSettledResult<unknown>>> = []
  try {
    const plan = initialPlan(scene)
    const plain = createPostgresGenerationSubmissionStore(h.pool!)
    expect(await plain.prepare(plan)).toEqual({ kind: 'prepared', row: row(plan) })
    const before = await snapshot(h)
    expect(Object.keys(before)).toHaveLength(18)
    const thirdPlan = { ...plan, generation_id: 'other-generation', user_id: 'other', plan_id: 'third-plan',
      idempotency_key: scene ? 'other-generation:scene' : null }
    const command = { generation_id: plan.generation_id, stage: plan.stage, plan_id: plan.plan_id,
      claim_token: 'first-token', now: claimedAt }
    clients.push(await openRetentionRaceClient(h.pool!, true))
    clients.push(await openRetentionRaceClient(h.pool!))
    clients.push(await openRetentionRaceClient(h.pool!))
    const [first, second, independent] = clients
    expect(new Set(clients.map(client => client.pid)).size).toBe(3)
    const firstTask = settleRetention(createPostgresGenerationStartStore(first.pool).startPrepared(command))
    running.push(firstTask)
    await atCommit(first, firstTask)
    const secondTask = settleRetention(createPostgresGenerationStartStore(second.pool)
      .startPrepared({ ...command, claim_token: 'loser-token' }))
    running.push(secondTask)
    expect(await waitRetentionBlocker(h.pool!, first.pid, second.pid, secondTask)).toContain(first.pid)
    // 第三账户的真实prepare/claim各自提交，不借外层手动BEGIN/COMMIT制造独立进展。
    const thirdStore = createPostgresGenerationSubmissionStore(independent.pool)
    const thirdPrepared = settleRetention(thirdStore.prepare(thirdPlan))
    running.push(thirdPrepared)
    expect(await boundedRetention(thirdPrepared)).toEqual({ status: 'fulfilled', value: { kind: 'prepared', row: row(thirdPlan) } })
    const thirdTask = settleRetention(createPostgresGenerationStartStore(independent.pool).startPrepared({ generation_id: thirdPlan.generation_id, stage: thirdPlan.stage,
      plan_id: thirdPlan.plan_id, claim_token: 'third-token', now: claimedAt }))
    running.push(thirdTask)
    expect(await boundedRetention(thirdTask)).toEqual({ status: 'fulfilled', value: { kind: 'started', row: row(thirdPlan, 'third-token') } })
    expect(independent.ended()).toBe('COMMIT')
    expect(first.ended()).toBeNull()
    expect(await snapshot(h)).toEqual({ ...before, generations: before.generations.map(item => item.id === 'other-generation' ? { ...item, status: 'processing', attempts: 1, updated_at: claimedAt } : item), generation_submissions: [row(plan), row(thirdPlan, 'third-token')] })
    expect(await waitRetentionBlocker(h.pool!, first.pid, second.pid, secondTask)).toContain(first.pid)
    first.releaseGate()
    expect(await boundedRetention(firstTask)).toEqual({ status: 'fulfilled', value: { kind: 'started', row: row(plan, 'first-token') } })
    expect(await boundedRetention(secondTask)).toEqual({ status: 'fulfilled', value: { kind: 'ineligible' } })
    expect(first.ended()).toBe('COMMIT')
    expect(second.ended()).toBe('COMMIT')
    for (const token of ['first-token', 'new-token']) expect(await createPostgresGenerationStartStore(h.pool!)
      .startPrepared({ ...command, claim_token: token })).toEqual({ kind: 'ineligible' })
    expect(await snapshot(h)).toEqual({ ...before, generations: before.generations.map(item => ({ ...item, status: 'processing', attempts: 1, updated_at: claimedAt })), generation_submissions: [row(plan, 'first-token'), row(thirdPlan, 'third-token')] })
    for (const userId of ['owner', 'other']) expect(await h.read({ userId, orderId: 'missing',
      generationId: userId === 'owner' ? 'generation' : 'other-generation' }))
      .toMatchObject({ balance: 10, ledger: 10, grants: 10, generation: 'processing' })
  } finally {
    for (const client of clients) client.releaseGate()
    await Promise.allSettled(running)
    try { await closeRetentionRaceClients(clients) } finally { await h.close() }
  }
}, 30_000)
