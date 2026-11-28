import { describe, expect, it } from 'vitest'
import { ledgerStatements, type LedgerEntry } from '../../src/server/credits'
import { createD1AccountDeletionStore } from '../../src/server/platform/database/d1-account-deletion-store'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { createD1GenerationCreateStore } from '../../src/server/platform/database/d1-generation-create-store'
import { createPostgresGenerationCreateStore } from '../../src/server/platform/database/postgres-generation-create-store'
import { applyPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { withPostgresAccountTransaction } from '../../src/server/platform/database/postgres-transactions'
import { PlanConflict, type InitialSubmissionPlan, type InitialSubmissionStore } from '../../src/server/generations/submission-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'

type Harness = Awaited<ReturnType<typeof createBusinessHarness>>
const now = '2035-06-01T00:00:00.000Z', later = '2035-06-02T00:00:00.000Z'
const body = '{ "z":1, "unicode":"图😀", "a":[2,1], "escaped":"\\n" }\n'
/** 固定假签名只验证逐字保存，不接触本机凭据或实际外部服务。 */
export function initialPlan(scene = false): InitialSubmissionPlan {
  return { generation_id: 'generation', stage: scene ? 'scene' : 'single', plan_id: 'plan', user_id: 'owner',
    provider: scene ? 'yir' : 'fal', schema_version: 1, endpoint: 'https://example.invalid?signature=fake',
    raw_body: body, auth_identity: 'fixture-version', idempotency_key: scene ? 'generation:scene' : null,
    continuation_body: scene ? '{ "frozen": "video" }\n' : null, now }
}
/** 真实入账与原生准入扣费建立成本10的任务；不直接INSERT任务或修改余额。 */
export async function setupInitialSubmission(backend: BusinessBackend, scene: boolean) {
  const h = await createBusinessHarness(backend)
  try {
    const marks = (n: number) => Array.from({ length: n }, (_, i) => h.d1 ? '?' : `$${i + 1}`).join(',')
    for (const owner of ['owner', 'other']) {
      await h.database.execute(`INSERT INTO users(id,email,created_at) VALUES (${marks(3)})`, [owner, `${owner}@example.test`, now])
      await h.database.execute(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,write_state,created_at)
        VALUES (${marks(7)})`, [`upload:${owner}`, owner, `uploads/${owner}/original`, 'image/png', 1, 'ready', now])
      const grant: LedgerEntry = { userId: owner, delta: 20, reason: 'purchase', idempotencyKey: `seed:${owner}` }
      if (h.d1) await h.d1.batch(ledgerStatements(h.d1, grant, now))
      else await withPostgresAccountTransaction(h.pool!, [owner], db => applyPostgresLedger(db, grant, now))
      const creation = h.d1 ? createD1GenerationCreateStore(h.d1) : createPostgresGenerationCreateStore(h.pool!)
      await creation.create({ id: owner === 'owner' ? 'generation' : 'other-generation', userId: owner,
        uploadId: `upload:${owner}`, templateId: 'default', durationId: 'short', durationSeconds: 5,
        creditsCost: 10, provider: scene ? 'yir' : 'fal', providerMeta: null, now, dailyCap: 0 })
    }
    return h
  } catch (error) { await h.close(); throw error }
}
/** 原十七表加提交表都完整比较；期望行由已知命令构造，不读取actual回填。 */
async function snapshot(h: Harness) {
  return { ...await recoveryStoreSnapshot(h), generation_submissions:
    await h.database.query('SELECT * FROM generation_submissions ORDER BY generation_id,stage') }
}
function prepared(plan: InitialSubmissionPlan) {
  const { now: created_at, ...fields } = plan
  return { ...fields, phase: 'prepared', claim_token: null, request_id: null, result_meta: null,
    accepted_at: null, retired_at: null, scene_cost_cents: null, created_at, updated_at: created_at }
}
export function initialSubmissionContract(backend: BusinessBackend, factory: (h: Harness) => InitialSubmissionStore) {
  for (const scene of [false, true]) describe(`${backend}初始${scene ? 'scene' : 'single'}`, () => {
    async function using(run: (h: Harness, store: InitialSubmissionStore, plan: InitialSubmissionPlan) => Promise<void>) {
      const h = await setupInitialSubmission(backend, scene)
      try { await run(h, factory(h), initialPlan(scene)) } finally { await h.close() }
    }
    it('真实成本任务逐字冻结且exact重试不改时间，claim只有一次执行资格', async () => {
      await using(async (h, store, plan) => {
        const before = await snapshot(h), row = prepared(plan)
        expect(Object.keys(before)).toHaveLength(18)
        expect(await store.prepare(plan)).toEqual({ kind: 'prepared', row })
        const after = { ...before, generation_submissions: [row] }
        expect(await snapshot(h)).toEqual(after)
        expect(await store.prepare({ ...plan, now: later })).toEqual({ kind: 'existing', row })
        expect(await snapshot(h)).toEqual(after)
        const command = { generation_id: plan.generation_id, stage: plan.stage, plan_id: plan.plan_id, claim_token: 'first-token', now: later }
        const claimed = { ...row, phase: 'inflight', claim_token: command.claim_token, updated_at: later }
        expect(await store.claim(command)).toEqual({ kind: 'claimed', row: claimed })
        expect(await store.claim(command)).toEqual({ kind: 'ineligible' })
        expect(await store.claim({ ...command, claim_token: 'replacement' })).toEqual({ kind: 'ineligible' })
        expect(await snapshot(h)).toEqual({ ...before, generation_submissions: [claimed] })
        expect(await h.read({ userId: 'owner', orderId: 'missing', generationId: 'generation' }))
          .toMatchObject({ balance: 10, ledger: 10, grants: 10, generation: 'queued' })
      })
    })
    it('不可变字段冲突不覆盖文本，NULL与空串不同，原18表不变', async () => {
      await using(async (h, store, plan) => {
        await store.prepare(plan)
        const before = await snapshot(h)
        for (const patch of [{ plan_id: 'other-plan' }, { raw_body: body.trim() }, { auth_identity: 'other-identity' },
          { endpoint: plan.endpoint + '&x=1' }, { continuation_body: scene ? '' : '{}' },
          { idempotency_key: scene ? 'other-key' : '' }]) {
          await expect(store.prepare({ ...plan, ...patch })).rejects.toBeInstanceOf(PlanConflict)
          expect(await snapshot(h)).toEqual(before)
        }
      })
    })
    for (const legacy of ["status='processing'", "status='queued',attempts=1"]) it(`旧执行痕迹无计划不首次冻结:${legacy}`, async () => {
      await using(async (h, store, plan) => {
        await h.database.execute(`UPDATE generations SET ${legacy} WHERE id='generation'`)
        const before = await snapshot(h)
        expect(await store.prepare(plan)).toEqual({ kind: 'ineligible' })
        expect(await snapshot(h)).toEqual(before)
      })
    })
    it('已有计划可在processing恢复但只prepared领取一次，初始stage与plan身份不可替换', async () => {
      await using(async (h, store, plan) => {
        const row = prepared(plan)
        expect(await store.prepare(plan)).toEqual({ kind: 'prepared', row })
        await h.database.execute("UPDATE generations SET status='processing',attempts=1 WHERE id='generation'")
        const before = await snapshot(h)
        expect(await store.prepare({ ...plan, now: later })).toEqual({ kind: 'existing', row })
        expect(await snapshot(h)).toEqual(before)
        const otherStage = { ...plan, stage: scene ? 'single' as const : 'scene' as const,
          continuation_body: scene ? null : '{}', plan_id: 'other-stage' }
        if (scene) await expect(store.prepare(otherStage)).rejects.toBeInstanceOf(PlanConflict)
        await expect(store.prepare({ ...plan, generation_id: 'other-generation', user_id: 'other' })).rejects.toBeInstanceOf(PlanConflict)
        expect(await snapshot(h)).toEqual(before)
        const command = { generation_id: plan.generation_id, stage: plan.stage, plan_id: plan.plan_id, claim_token: 'resumed-token', now: later }
        const inflight = { ...row, phase: 'inflight', claim_token: command.claim_token, updated_at: later }
        expect(await store.claim(command)).toEqual({ kind: 'claimed', row: inflight })
        expect(await store.prepare(plan)).toEqual({ kind: 'existing', row: inflight })
        expect(await store.claim(command)).toEqual({ kind: 'ineligible' })
        expect(await snapshot(h)).toEqual({ ...before, generation_submissions: [inflight] })
      })
    })
    it('accepted仅可读历史计划，不重置token或再次授执行资格', async () => {
      await using(async (h, store, plan) => {
        await store.prepare(plan)
        await h.database.execute("UPDATE generations SET status='processing',attempts=1 WHERE id='generation'")
        await h.database.execute("UPDATE generation_submissions SET phase='accepted',claim_token='accepted-token',request_id='remote',result_meta='{}',accepted_at='accepted'")
        const before = await snapshot(h)
        const accepted = { ...prepared(plan), phase: 'accepted', claim_token: 'accepted-token', request_id: 'remote', result_meta: '{}', accepted_at: 'accepted' }
        expect(await store.prepare({ ...plan, now: later })).toEqual({ kind: 'existing', row: accepted })
        expect(await store.claim({ generation_id: plan.generation_id, stage: plan.stage, plan_id: plan.plan_id,
          claim_token: 'replacement', now: later })).toEqual({ kind: 'ineligible' })
        expect(await snapshot(h)).toEqual(before)
      })
    })
    // fixture只改变资格，不伪装失败/退款业务已执行；完整快照从资格变更之后比较。
    const invalid = ["UPDATE users SET status='banned' WHERE id='owner'",
      "UPDATE generations SET status='failed' WHERE id='generation'",
      "UPDATE generations SET status='succeeded' WHERE id='generation'",
      "DELETE FROM generations WHERE id='generation'",
      "UPDATE generations SET refunded=1 WHERE id='generation'",
      "UPDATE generations SET removed_at='removed' WHERE id='generation'",
      "UPDATE generations SET expired_at='expired' WHERE id='generation'",
      "UPDATE generations SET provider_request_id='remote' WHERE id='generation'",
      "UPDATE generations SET provider='mock' WHERE id='generation'",
      "UPDATE uploads SET write_state='pending' WHERE id='upload:owner'",
      "UPDATE uploads SET expired_at='expired' WHERE id='upload:owner'",
      "UPDATE uploads SET user_id='other' WHERE id='upload:owner'",
      "DELETE FROM uploads WHERE id='upload:owner'"]
    for (const change of invalid) for (const exists of [false, true]) it(`live资格:${exists}:${change}`, async () => {
      await using(async (h, store, plan) => {
        if (exists) await store.prepare(plan)
        await h.database.execute(change)
        const before = await snapshot(h)
        expect(await store.prepare({ ...plan, now: later })).toEqual({ kind: 'ineligible' })
        expect(await store.claim({ generation_id: plan.generation_id, stage: plan.stage, plan_id: plan.plan_id,
          claim_token: 'never-used', now: later })).toEqual({ kind: 'ineligible' })
        expect(await snapshot(h)).toEqual(before)
      })
    })
    if (backend === 'd1') it('原生尾触发器错误保留原对象与堆栈，prepare/claim均完整回滚', async () => {
      await using(async (h, _store, plan) => {
        const observer = observeRecoveryDriver(h), store = factory({ ...h, ...observer.native })
        for (const claim of [false, true]) {
          if (claim) await store.prepare(plan)
          const before = await snapshot(h)
          await h.database.execute(`CREATE TRIGGER submission_probe AFTER ${claim ? 'UPDATE' : 'INSERT'} ON generation_submissions
            BEGIN SELECT RAISE(ABORT,'submission tail probe'); END`)
          const error = await (claim ? store.claim({ generation_id: plan.generation_id, stage: plan.stage,
            plan_id: plan.plan_id, claim_token: 'token', now: later }) : store.prepare(plan)).catch(failure => failure)
          expect(observer.errors).toHaveLength(claim ? 2 : 1)
          expect(error).toBe(observer.errors.at(-1)?.error)
          expect(error).toBeInstanceOf(Error)
          expect(error instanceof Error ? error.stack : null).toBe(observer.errors.at(-1)?.stack)
          expect(await snapshot(h)).toEqual(before)
          await h.database.execute('DROP TRIGGER submission_probe')
        }
      })
    })
    it('unknown保留原token，退休不复活', async () => {
      await using(async (h, store, plan) => {
        await store.prepare(plan)
        await h.database.execute("UPDATE generation_submissions SET phase='unknown',claim_token='original'")
        const before = await snapshot(h)
        expect(await store.prepare({ ...plan, now: later })).toEqual({ kind: 'existing', row: { ...prepared(plan), phase: 'unknown', claim_token: 'original' } })
        expect(await store.claim({ generation_id: plan.generation_id, stage: plan.stage, plan_id: plan.plan_id,
          claim_token: 'replacement', now: later })).toEqual({ kind: 'ineligible' })
        expect(await snapshot(h)).toEqual(before)
        // 使用真实注销提交退休计划；并发两向COMMIT门仍由后继竞态叶覆盖。
        const deletion = h.d1 ? createD1AccountDeletionStore(h.d1) : createPostgresAccountDeletionStore(h.pool!)
        await deletion.commit({ expected: await deletion.preflight('owner'), emailHash: 'owner-hash', now: later })
        const retired = await snapshot(h)
        expect(await store.prepare(plan)).toEqual({ kind: 'ineligible' })
        expect(await snapshot(h)).toEqual(retired)
      })
    })
  })
}
