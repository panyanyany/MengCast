import { expect, it } from 'vitest'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { createPostgresGenerationStartStore } from '../../src/server/platform/database/postgres-generation-start-store'
import { createPostgresGenerationSubmissionStore } from '../../src/server/platform/database/postgres-generation-submission-store'
import { initialPlan, setupInitialSubmission } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { expectedDeletion } from './media-retention-deletion-support'
import { boundedRetention, closeRetentionRaceClients, openRetentionRaceClient,
  settleRetention, waitRetentionBlocker } from './media-retention-race-support'

type Client = Awaited<ReturnType<typeof openRetentionRaceClient>>
type Harness = Awaited<ReturnType<typeof setupInitialSubmission>>
const now = '2035-06-02T00:00:00.000Z'

/** 全十八表完整观察；仅新生成退款流水ID核格式后归一，不回填业务期望。 */
async function snapshot(h: Harness, deleted = false) {
  const result: Record<string, Record<string, unknown>[]> = { ...await recoveryStoreSnapshot(h), generation_submissions:
    await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage') }
  if (deleted) result.credit_ledger = result.credit_ledger.map(row => {
    if (row.idempotency_key !== 'account_deleted:owner') return row
    expect(row.id).toMatch(/^led_[A-Za-z0-9_-]+$/)
    return { ...row, id: '<generated-ledger-id>' }
  })
  return result
}
/** 旧期望追加金融新行，按稳定主键排序比较，保留十八表所有字段。 */
function normalized(state: Record<string, Record<string, unknown>[]>) {
  const keys: Record<string, string[]> = { credit_ledger: ['idempotency_key'], credit_allocations: ['ledger_key', 'grant_id'],
    deleted_accounts: ['email_hash'], media_cleanup_targets: ['operation_id', 'kind', 'target_id'],
    media_gc_state: ['prefix'], generation_submissions: ['generation_id', 'stage'] }
  return Object.fromEntries(Object.entries(state).map(([table, rows]) => {
    const key = (row: Record<string, unknown>) => JSON.stringify((keys[table] ?? ['id']).map(column => row[column]))
    return [table, [...rows].sort((a, b) => key(a).localeCompare(key(b)))]
  }))
}
async function atCommit(client: Client, task: Promise<PromiseSettledResult<unknown>>) {
  await boundedRetention(Promise.race([client.reached, task.then(result => {
    if (result.status === 'rejected') throw result.reason
    throw new Error('Submission deletion race completed before COMMIT gate')
  })]))
}

for (const scene of [false, true]) for (const claimFirst of [false, true]) it(`PG ${scene ? 'scene' : 'single'}真实注销与原子start两向竞争：${claimFirst ? 'start先' : '注销先'}`, async () => {
  const h = await setupInitialSubmission('postgres', scene)
  const clients: Client[] = []
  const running: Array<Promise<PromiseSettledResult<unknown>>> = []
  try {
    // 非金融合法种子使本人清除与另一账户会话保留都有非空对象。
    await h.database.execute(`INSERT INTO sessions(id,user_id,expires_at,created_at)
      VALUES ('owner-session','owner','2040-01-01','2035-06-01'),('other-session','other','2040-01-01','2035-06-01')`)
    const plan = initialPlan(scene), { now: createdAt, ...fields } = plan
    const prepared = { ...fields, phase: 'prepared', claim_token: null, request_id: null, result_meta: null,
      accepted_at: null, retired_at: null, scene_cost_cents: null, created_at: createdAt, updated_at: createdAt }
    const plain = createPostgresGenerationSubmissionStore(h.pool!)
    expect(await plain.prepare(plan)).toEqual({ kind: 'prepared', row: prepared })
    const before = await snapshot(h)
    expect(Object.keys(before)).toHaveLength(18)
    const deletion = createPostgresAccountDeletionStore(h.pool!)
    const identity = await deletion.preflight('owner')
    const deleteCommand = { expected: identity, emailHash: 'owner-hash', now }
    const claimCommand = { generation_id: plan.generation_id, stage: plan.stage, plan_id: plan.plan_id,
      claim_token: 'winner-token', now }
    clients.push(await openRetentionRaceClient(h.pool!, true))
    clients.push(await openRetentionRaceClient(h.pool!))
    const [holder, waiter] = clients
    const claimStore = createPostgresGenerationStartStore((claimFirst ? holder : waiter).pool)
    const deleteStore = createPostgresAccountDeletionStore((claimFirst ? waiter : holder).pool)
    const first = settleRetention<unknown>(claimFirst ? claimStore.startPrepared(claimCommand) : deleteStore.commit(deleteCommand))
    running.push(first)
    await atCommit(holder, first)
    const second = settleRetention<unknown>(claimFirst ? deleteStore.commit(deleteCommand) : claimStore.startPrepared(claimCommand))
    running.push(second)
    expect(await waitRetentionBlocker(h.pool!, holder.pid, waiter.pid, second)).toContain(holder.pid)
    expect(await snapshot(h)).toEqual(before)
    holder.releaseGate()
    const firstResult = await boundedRetention(first), secondResult = await boundedRetention(second)
    expect(firstResult.status).toBe('fulfilled')
    expect(secondResult.status).toBe('fulfilled')
    const claimResult = claimFirst ? firstResult : secondResult
    expect(claimResult).toEqual({ status: 'fulfilled', value: claimFirst
      ? { kind: 'started', row: { ...prepared, phase: 'inflight', claim_token: 'winner-token', updated_at: now } }
      : { kind: 'ineligible' } })
    expect(holder.ended()).toBe('COMMIT')
    expect(waiter.ended()).toBe('COMMIT')
    const retired = { ...prepared, phase: claimFirst ? 'inflight' : 'prepared',
      claim_token: claimFirst ? 'winner-token' : null, endpoint: null, raw_body: null,
      continuation_body: null, result_meta: null, retired_at: now, updated_at: now }
    expect(normalized(await snapshot(h, true))).toEqual(normalized({ ...expectedDeletion(before, 'owner', 'owner-hash', now),
      generation_submissions: [retired] }))
    expect(await createPostgresGenerationStartStore(h.pool!).startPrepared(claimCommand)).toEqual({ kind: 'ineligible' })
    expect(await plain.prepare(plan)).toEqual({ kind: 'ineligible' })
    expect(normalized(await snapshot(h, true))).toEqual(normalized({ ...expectedDeletion(before, 'owner', 'owner-hash', now),
      generation_submissions: [retired] }))
    expect(await h.read({ userId: 'owner', orderId: 'missing', generationId: 'generation' }))
      .toMatchObject({ balance: 0, ledger: 0, grants: 0, generation: null })
    expect(await h.read({ userId: 'other', orderId: 'missing', generationId: 'other-generation' }))
      .toMatchObject({ balance: 10, ledger: 10, grants: 10, generation: 'queued' })
  } finally {
    for (const client of clients) client.releaseGate()
    await Promise.allSettled(running)
    try { await closeRetentionRaceClients(clients) } finally { await h.close() }
  }
}, 30_000)
