import { describe, expect, it } from 'vitest'
import { ReceiptConflict, type InitialSubmissionReceipt, type InitialSubmissionReceiptStore } from '../../src/server/generations/submission-store'
import { createD1GenerationSubmissionStore } from '../../src/server/platform/database/d1-generation-submission-store'
import { createPostgresGenerationSubmissionStore } from '../../src/server/platform/database/postgres-generation-submission-store'
import { createD1AccountDeletionStore } from '../../src/server/platform/database/d1-account-deletion-store'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { createD1GenerationFailureStore } from '../../src/server/platform/database/d1-generation-failure-store'
import { createPostgresGenerationFailureStore } from '../../src/server/platform/database/postgres-generation-failure-store'
import { initialPlan, setupInitialSubmission } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'
import type { BusinessBackend } from './business-harness'

type Harness = Awaited<ReturnType<typeof setupInitialSubmission>>
const now = '2035-06-03T00:00:00.000Z', later = '2035-06-04T00:00:00.000Z'
const meta = '{ "signed":"fake", "unicode":"图😀", "a":[2,1] }\n'
/** 完整十八表观察；source变化只作为record之前已提交的业务事实，不回填收据期望。 */
async function snapshot(h: Harness) {
  return { ...await recoveryStoreSnapshot(h), generation_submissions:
    await h.database.query('SELECT * FROM generation_submissions ORDER BY generation_id,stage') }
}
/** 初始计划与token完全来自已知命令，不能由actual字段反推正确结果。 */
function claimedRow(scene: boolean, unknown: boolean) {
  const { now: created_at, ...plan } = initialPlan(scene)
  return { ...plan, phase: unknown ? 'unknown' : 'inflight', claim_token: 'claim-token', request_id: null,
    result_meta: null, accepted_at: null, retired_at: null, scene_cost_cents: null, created_at, updated_at: created_at }
}
export function submissionReceiptContract(backend: BusinessBackend, factory: (h: Harness) => InitialSubmissionReceiptStore) {
  for (const scene of [false, true]) describe(`${backend} ${scene ? 'scene' : 'single'}收据事实`, () => {
    async function using(run: (h: Harness, store: InitialSubmissionReceiptStore, command: InitialSubmissionReceipt) => Promise<void>, unknown = false, claim = true) {
      const h = await setupInitialSubmission(backend, scene)
      try {
        const plan = initialPlan(scene)
        const initial = h.d1 ? createD1GenerationSubmissionStore(h.d1) : createPostgresGenerationSubmissionStore(h.pool!)
        expect((await initial.prepare(plan)).kind).toBe('prepared')
        if (claim) expect((await initial.claim({ generation_id: plan.generation_id, stage: plan.stage,
          plan_id: plan.plan_id, claim_token: 'claim-token', now: plan.now })).kind).toBe('claimed')
        if (unknown) await h.database.execute("UPDATE generation_submissions SET phase='unknown'")
        await run(h, factory(h), { generationId: plan.generation_id, stage: plan.stage, planId: plan.plan_id,
          claimToken: 'claim-token', requestId: 'remote-request', resultMeta: meta, now })
      } finally { await h.close() }
    }
    for (const unknown of [false, true]) it(`真实claim记录accepted且exact重放不改时间:${unknown}`, async () => {
      await using(async (h, store, command) => {
        const before = await snapshot(h), source = claimedRow(scene, unknown)
        expect(Object.keys(before)).toHaveLength(18)
        expect(before.generation_submissions).toEqual([source])
        const accepted = { ...source, phase: 'accepted', request_id: command.requestId,
          result_meta: meta, accepted_at: now, updated_at: now }
        expect(await store.recordReceipt(command)).toEqual({ kind: 'recorded' })
        expect(await snapshot(h)).toEqual({ ...before, generation_submissions: [accepted] })
        expect(await store.recordReceipt({ ...command, now: later })).toEqual({ kind: 'existing' })
        expect(await snapshot(h)).toEqual({ ...before, generation_submissions: [accepted] })
        expect(await h.read({ userId: 'owner', orderId: 'missing', generationId: 'generation' }))
          .toMatchObject({ balance: 10, ledger: 10, grants: 10, generation: 'queued' })
      }, unknown)
    })
    it('错误plan/token/stage/missing及prepared都不授记录资格', async () => {
      await using(async (h, store, command) => {
        const before = await snapshot(h)
        for (const patch of [{ planId: 'wrong' }, { claimToken: 'wrong' }, { generationId: 'missing' },
          { stage: scene ? 'single' as const : 'scene' as const }]) {
          expect(await store.recordReceipt({ ...command, ...patch })).toEqual({ kind: 'not_matched' })
          expect(await snapshot(h)).toEqual(before)
        }
      })
      await using(async (h, store, command) => {
        const before = await snapshot(h)
        expect(await store.recordReceipt(command)).toEqual({ kind: 'not_matched' })
        expect(await snapshot(h)).toEqual(before)
      }, false, false)
    })
    it('异收据冲突保原事实，meta空串合法且不等于JSON或NULL', async () => {
      await using(async (h, store, command) => {
        expect(await store.recordReceipt({ ...command, resultMeta: '' })).toEqual({ kind: 'recorded' })
        const before = await snapshot(h)
        expect(before.generation_submissions).toEqual([{ ...claimedRow(scene, false), phase: 'accepted',
          request_id: command.requestId, result_meta: '', accepted_at: now, updated_at: now }])
        for (const patch of [{ requestId: 'different' }, { resultMeta: '{}' }, { resultMeta: meta }]) {
          await expect(store.recordReceipt({ ...command, ...patch })).rejects.toBeInstanceOf(ReceiptConflict)
          expect(await snapshot(h)).toEqual(before)
        }
      })
    })
    for (const receiptFirst of [false, true]) it(`真实注销与收据先后敏感字段保持NULL:${receiptFirst}`, async () => {
      await using(async (h, store, command) => {
        if (receiptFirst) expect(await store.recordReceipt(command)).toEqual({ kind: 'recorded' })
        const deletion = h.d1 ? createD1AccountDeletionStore(h.d1) : createPostgresAccountDeletionStore(h.pool!)
        await deletion.commit({ expected: await deletion.preflight('owner'), emailHash: 'owner-hash', now: later })
        const before = await snapshot(h)
        const retired = { ...claimedRow(scene, false), endpoint: null, raw_body: null, continuation_body: null,
          retired_at: later, updated_at: later, ...(receiptFirst ? { phase: 'accepted', request_id: command.requestId, accepted_at: now } : {}) }
        expect(before.generation_submissions).toEqual([retired])
        expect(await store.recordReceipt({ ...command, resultMeta: 'late-sensitive', now: later }))
          .toEqual({ kind: receiptFirst ? 'existing' : 'recorded' })
        const accepted = receiptFirst ? retired : { ...retired, phase: 'accepted', request_id: command.requestId, accepted_at: later }
        expect(await snapshot(h)).toEqual({ ...before, generation_submissions: [accepted] })
        await expect(store.recordReceipt({ ...command, requestId: 'another' })).rejects.toBeInstanceOf(ReceiptConflict)
        expect(await snapshot(h)).toEqual({ ...before, generation_submissions: [accepted] })
        expect(await h.read({ userId: 'owner', orderId: 'missing', generationId: 'generation' }))
          .toMatchObject({ balance: 0, ledger: 0, grants: 0, generation: null })
      })
    })
    it('真实终局失败退款后仅记录收据，不复活任务或重改三账', async () => {
      await using(async (h, store, command) => {
        const failure = h.d1 ? createD1GenerationFailureStore(h.d1) : createPostgresGenerationFailureStore(h.pool!)
        expect(await failure.fail({ generationId: command.generationId, code: 'timeout', message: 'Timed out', now })).toBe(true)
        const before = await snapshot(h)
        expect(await store.recordReceipt(command)).toEqual({ kind: 'recorded' })
        expect(await snapshot(h)).toEqual({ ...before, generation_submissions: [{ ...claimedRow(scene, false),
          phase: 'accepted', request_id: command.requestId, result_meta: meta, accepted_at: now, updated_at: now }] })
        expect(await h.read({ userId: 'owner', orderId: 'missing', generationId: 'generation' }))
          .toMatchObject({ balance: 20, ledger: 20, grants: 20, generation: 'failed' })
      })
    })
    if (backend === 'd1') it('原生尾触发器错误同对象同stack，十八表整退', async () => {
      await using(async (h, _store, command) => {
        const observer = observeRecoveryDriver(h), store = factory({ ...h, ...observer.native })
        const before = await snapshot(h)
        await h.database.execute(`CREATE TRIGGER receipt_probe AFTER UPDATE ON generation_submissions
          BEGIN SELECT RAISE(ABORT,'receipt tail probe'); END`)
        const error = await store.recordReceipt(command).catch(failure => failure)
        expect(observer.errors).toHaveLength(1)
        expect(error).toBeInstanceOf(Error)
        expect(error).toBe(observer.errors[0].error)
        expect(error instanceof Error ? error.stack : null).toBe(observer.errors[0].stack)
        expect(observer.errors[0].stack).toBeTruthy()
        expect(await snapshot(h)).toEqual(before)
      })
    })
  })
}
