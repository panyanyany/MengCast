import { expect, it } from 'vitest'
import type { Pool, PoolClient } from 'pg'
import { createPostgresSubmissionReceiptStore } from '../../src/server/platform/database/postgres-submission-receipt-store'
import { createPostgresGenerationSubmissionStore } from '../../src/server/platform/database/postgres-generation-submission-store'
import { initialPlan, setupInitialSubmission } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'

/** 透明观察专用连接实际query异常，既不改SQL/参数/结果，也不改变release生命周期。 */
function observeSubmissionPool(pool: Pool) {
  const failures: Array<{ error: unknown; stack: string | undefined }> = []
  return {
    failures,
    pool: { async connect(): Promise<PoolClient> {
      const client = await pool.connect()
      return new Proxy(client, { get(target, key) {
        if (key === 'query') return async (sql: string, parameters?: unknown[]) => {
          try { return await target.query(sql, parameters) }
          catch (error) {
            failures.push({ error, stack: error instanceof Error ? error.stack : undefined })
            throw error
          }
        }
        const value = Reflect.get(target, key)
        return typeof value === 'function' ? value.bind(target) : value
      } })
    } },
  }
}

/** 全部十八表都参与整退比较，提交行期望不能从失败后的actual反推。 */
async function snapshot(h: Awaited<ReturnType<typeof setupInitialSubmission>>) {
  return { ...await recoveryStoreSnapshot(h), generation_submissions:
    await h.database.query('SELECT * FROM generation_submissions ORDER BY generation_id,stage') }
}

for (const scene of [false, true]) it(`PG ${scene ? 'scene' : 'single'}收据尾异常保原Error且十八表整退`, async () => {
  const h = await setupInitialSubmission('postgres', scene)
  try {
    const plan = initialPlan(scene)
    const initial = createPostgresGenerationSubmissionStore(h.pool!)
    expect((await initial.prepare(plan)).kind).toBe('prepared')
    expect((await initial.claim({ generation_id: plan.generation_id, stage: plan.stage, plan_id: plan.plan_id,
      claim_token: 'receipt-token', now: plan.now })).kind).toBe('claimed')
    const observer = observeSubmissionPool(h.pool!)
    const store = createPostgresSubmissionReceiptStore(observer.pool)
    const before = await snapshot(h)
    expect(Object.keys(before)).toHaveLength(18)
    // 真正AFTER UPDATE尾异常发生于store自己的事务，不用外层BEGIN模拟整退。
    await h.database.execute(`CREATE FUNCTION receipt_tail_probe() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'receipt tail probe'; RETURN NEW; END $$`)
    await h.database.execute(`CREATE TRIGGER receipt_tail_probe AFTER UPDATE ON generation_submissions
      FOR EACH ROW EXECUTE FUNCTION receipt_tail_probe()`)
    const error: unknown = await store.recordReceipt({ generationId: plan.generation_id, stage: plan.stage,
      planId: plan.plan_id, claimToken: 'receipt-token', requestId: 'remote-request',
      resultMeta: '{ "signed": "fake" }\n', now: '2035-06-03T00:00:00.000Z' }).catch(failure => failure)
    expect(observer.failures).toHaveLength(1)
    expect(error).toBeInstanceOf(Error)
    expect(error).toBe(observer.failures[0].error)
    expect(error instanceof Error ? error.stack : undefined).toBe(observer.failures[0].stack)
    expect(observer.failures[0].stack).toBeTruthy()
    expect(error && typeof error === 'object' ? Reflect.get(error, 'code') : null).toBe('P0001')
    expect(await snapshot(h)).toEqual(before)
    expect(await h.read({ userId: 'owner', orderId: 'missing', generationId: 'generation' }))
      .toMatchObject({ balance: 10, ledger: 10, grants: 10, generation: 'queued' })
  } finally { await h.close() }
})
