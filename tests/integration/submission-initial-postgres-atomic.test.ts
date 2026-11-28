import { expect, it } from 'vitest'
import type { Pool, PoolClient } from 'pg'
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

for (const scene of [false, true]) for (const claim of [false, true])
  it(`PG ${scene ? 'scene' : 'single'} ${claim ? 'claim' : 'prepare'}尾异常保原Error且十八表整退`, async () => {
    const h = await setupInitialSubmission('postgres', scene)
    try {
      const observer = observeSubmissionPool(h.pool!)
      const store = createPostgresGenerationSubmissionStore(observer.pool)
      const plan = initialPlan(scene)
      if (claim) expect((await store.prepare(plan)).kind).toBe('prepared')
      const before = await snapshot(h)
      expect(Object.keys(before)).toHaveLength(18)
      // 真实AFTER触发器在写入尾部拒绝；所有业务写入必须属于store自己的事务。
      await h.database.execute(`CREATE FUNCTION submission_tail_probe() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'submission tail probe'; RETURN NEW; END $$`)
      await h.database.execute(`CREATE TRIGGER submission_tail_probe AFTER ${claim ? 'UPDATE' : 'INSERT'}
        ON generation_submissions FOR EACH ROW EXECUTE FUNCTION submission_tail_probe()`)
      const error: unknown = await (claim ? store.claim({ generation_id: plan.generation_id, stage: plan.stage,
        plan_id: plan.plan_id, claim_token: 'tail-token', now: '2035-06-02T00:00:00.000Z' }) : store.prepare(plan))
        .catch(failure => failure)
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
