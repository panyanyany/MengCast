import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { createD1SubmissionUnknownStore } from '../../src/server/platform/database/d1-submission-unknown-store'
import { createPostgresSubmissionUnknownStore } from '../../src/server/platform/database/postgres-submission-unknown-store'
import { createD1GenerationSubmissionStore } from '../../src/server/platform/database/d1-generation-submission-store'
import { createPostgresGenerationSubmissionStore } from '../../src/server/platform/database/postgres-generation-submission-store'
import { createD1SubmissionReceiptStore } from '../../src/server/platform/database/d1-submission-receipt-store'
import { createPostgresSubmissionReceiptStore } from '../../src/server/platform/database/postgres-submission-receipt-store'
import { createD1AccountDeletionStore } from '../../src/server/platform/database/d1-account-deletion-store'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { initialPlan, setupInitialSubmission } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'

type Harness = Awaited<ReturnType<typeof setupInitialSubmission>>
type Native = { d1?: D1Database; pool?: { connect(): Promise<PoolClient> } }
const now = '2035-06-03T00:00:00.000Z', later = '2035-06-04T00:00:00.000Z'
const factory = (h: Native) => h.d1 ? createD1SubmissionUnknownStore(h.d1) : createPostgresSubmissionUnknownStore(h.pool!)
const initial = (h: Native) => h.d1 ? createD1GenerationSubmissionStore(h.d1) : createPostgresGenerationSubmissionStore(h.pool!)
/** 十八表完整比较，不把actual业务字段回填期望。 */
async function snapshot(h: Harness) {
  return { ...await recoveryStoreSnapshot(h), generation_submissions:
    await h.database.query('SELECT * FROM generation_submissions ORDER BY generation_id,stage') }
}
/** 透明观察真实PG专用client.query异常；D1复用同样不改SQL或结果的原生观测器。 */
function observe(h: Harness) {
  if (h.d1) return observeRecoveryDriver(h)
  const errors: Array<{ error: unknown; stack: string | undefined }> = []
  return { errors, native: { pool: { async connect() {
    const client = await h.pool!.connect()
    return new Proxy(client, { get(target, key) {
      if (key === 'query') return async (sql: string, parameters?: unknown[]) => {
        try { return await target.query(sql, parameters) }
        catch (error) { errors.push({ error, stack: error instanceof Error ? error.stack : undefined }); throw error }
      }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    } })
  } } } }
}
for (const backend of ['d1', 'postgres'] as const) for (const scene of [false, true]) describe(`${backend} ${scene ? 'scene' : 'single'} unknown CAS`, () => {
  async function using(run: (h: Harness, command: { generation_id: string; stage: 'single' | 'scene'; plan_id: string; claim_token: string; now: string }) => Promise<void>, claim = true) {
    const h = await setupInitialSubmission(backend, scene)
    try {
      const plan = initialPlan(scene), command = { generation_id: plan.generation_id, stage: plan.stage,
        plan_id: plan.plan_id, claim_token: 'original-token', now }
      expect((await initial(h).prepare(plan)).kind).toBe('prepared')
      if (claim) expect((await initial(h).claim({ ...command, now: plan.now })).kind).toBe('claimed')
      await run(h, command)
    } finally { await h.close() }
  }
  it('真实inflight首次标unknown，重复保持时间与token且不可重领', async () => {
    await using(async (h, command) => {
      const before = await snapshot(h)
      const { now: created_at, ...plan } = initialPlan(scene)
      expect(before.generation_submissions).toEqual([{ ...plan, phase: 'inflight', claim_token: command.claim_token,
        request_id: null, result_meta: null, accepted_at: null, retired_at: null, scene_cost_cents: null, created_at, updated_at: created_at }])
      expect(Object.keys(before)).toHaveLength(18)
      expect(await factory(h).markUnknown(command)).toEqual({ kind: 'marked' })
      const after = { ...before, generation_submissions: [{ ...plan, phase: 'unknown', claim_token: command.claim_token,
        request_id: null, result_meta: null, accepted_at: null, retired_at: null, scene_cost_cents: null, created_at, updated_at: now }] }
      expect(await snapshot(h)).toEqual(after)
      expect(await factory(h).markUnknown({ ...command, now: later })).toEqual({ kind: 'existing' })
      expect(await initial(h).claim({ ...command, claim_token: 'replacement' })).toEqual({ kind: 'ineligible' })
      expect(await snapshot(h)).toEqual(after)
      expect(await h.read({ userId: 'owner', orderId: 'missing', generationId: 'generation' }))
        .toMatchObject({ balance: 10, ledger: 10, grants: 10, generation: 'queued' })
    })
  })
  it('错误plan/token/missing/prepared均零写', async () => {
    for (const claim of [false, true]) await using(async (h, command) => {
      const before = await snapshot(h)
      for (const patch of claim ? [{ plan_id: 'wrong' }, { claim_token: 'wrong' }, { generation_id: 'missing' }] : [{}]) {
        expect(await factory(h).markUnknown({ ...command, ...patch })).toEqual({ kind: 'not_matched' })
        expect(await snapshot(h)).toEqual(before)
      }
    }, claim)
  })
  it('accepted晚错误不可降级或改变receipt与time', async () => {
    await using(async (h, command) => {
      const receipts = h.d1 ? createD1SubmissionReceiptStore(h.d1) : createPostgresSubmissionReceiptStore(h.pool!)
      expect(await receipts.recordReceipt({ generationId: command.generation_id, stage: command.stage,
        planId: command.plan_id, claimToken: command.claim_token, requestId: 'remote', resultMeta: '{ "fake":1 }\n', now })).toEqual({ kind: 'recorded' })
      const before = await snapshot(h)
      expect(await factory(h).markUnknown({ ...command, now: later })).toEqual({ kind: 'not_matched' })
      expect(await snapshot(h)).toEqual(before)
    })
  })
  it('实际注销后unknown仅保持敏感NULL与原token，不重领不复活', async () => {
    await using(async (h, command) => {
      const deletion = h.d1 ? createD1AccountDeletionStore(h.d1) : createPostgresAccountDeletionStore(h.pool!)
      await deletion.commit({ expected: await deletion.preflight('owner'), emailHash: 'owner-hash', now })
      const before = await snapshot(h)
      expect(await factory(h).markUnknown({ ...command, now: later })).toEqual({ kind: 'marked' })
      const { now: created_at, ...plan } = initialPlan(scene)
      const after = { ...before, generation_submissions: [{ ...plan, endpoint: null, raw_body: null, continuation_body: null,
        phase: 'unknown', claim_token: command.claim_token, request_id: null, result_meta: null, accepted_at: null,
        retired_at: now, scene_cost_cents: null, created_at, updated_at: later }] }
      expect(await snapshot(h)).toEqual(after)
      expect(await initial(h).claim(command)).toEqual({ kind: 'ineligible' })
      expect(await factory(h).markUnknown({ ...command, now: '2035-06-05' })).toEqual({ kind: 'existing' })
      expect(await snapshot(h)).toEqual(after)
      expect(await h.read({ userId: 'owner', orderId: 'missing', generationId: 'generation' }))
        .toMatchObject({ balance: 0, ledger: 0, grants: 0, generation: null })
    })
  })
  it('原生尾driver错误同对象同stack且十八表整退', async () => {
    await using(async (h, command) => {
      const observer = observe(h), store = factory(observer.native)
      const before = await snapshot(h)
      if (backend === 'd1') await h.database.execute(`CREATE TRIGGER unknown_probe AFTER UPDATE ON generation_submissions
        BEGIN SELECT RAISE(ABORT,'unknown tail probe'); END`)
      else {
        await h.database.execute(`CREATE FUNCTION unknown_probe() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'unknown tail probe'; RETURN NEW; END $$`)
        await h.database.execute(`CREATE TRIGGER unknown_probe AFTER UPDATE ON generation_submissions
          FOR EACH ROW EXECUTE FUNCTION unknown_probe()`)
      }
      const error = await store.markUnknown(command).catch(failure => failure)
      expect(observer.errors).toHaveLength(1)
      expect(error).toBeInstanceOf(Error)
      expect(error).toBe(observer.errors[0].error)
      expect(error instanceof Error ? error.stack : null).toBe(observer.errors[0].stack)
      expect(observer.errors[0].stack).toBeTruthy()
      expect(await snapshot(h)).toEqual(before)
    })
  })
})
