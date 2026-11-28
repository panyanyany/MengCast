import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { createD1GenerationSubmissionStore } from '../../src/server/platform/database/d1-generation-submission-store'
import { createPostgresGenerationSubmissionStore } from '../../src/server/platform/database/postgres-generation-submission-store'
import { createD1GenerationStartStore } from '../../src/server/platform/database/d1-generation-start-store'
import { createPostgresGenerationStartStore } from '../../src/server/platform/database/postgres-generation-start-store'
import { createD1SubmissionReceiptStore } from '../../src/server/platform/database/d1-submission-receipt-store'
import { createPostgresSubmissionReceiptStore } from '../../src/server/platform/database/postgres-submission-receipt-store'
import { createD1SubmissionUnknownStore } from '../../src/server/platform/database/d1-submission-unknown-store'
import { createPostgresSubmissionUnknownStore } from '../../src/server/platform/database/postgres-submission-unknown-store'
import { createD1AccountDeletionStore } from '../../src/server/platform/database/d1-account-deletion-store'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { initialPlan, setupInitialSubmission } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'

type Harness = Awaited<ReturnType<typeof setupInitialSubmission>>
type Native = { d1?: D1Database; pool?: { connect(): Promise<PoolClient> } }
const factory = (h: Native) => h.d1 ? createD1GenerationSubmissionStore(h.d1) : createPostgresGenerationSubmissionStore(h.pool!)
const startedAt = '2035-06-02T00:00:00.000Z'
const acceptedAt = '2035-06-03T00:00:00.000Z'
/** 原十八表快照始终显式泛型，避免unknown[]污染独立期望。 */
async function snapshot(h: Harness): Promise<Record<string, Record<string, unknown>[]>> {
  return { ...await recoveryStoreSnapshot(h), generation_submissions:
    await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage') }
}
/** PG观察实际client.query；D1复用已接受原驱动观察器。 */
function observe(h: Harness) {
  if (h.d1) return observeRecoveryDriver(h)
  const errors: { error: unknown; stack: string | undefined }[] = []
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
for (const backend of ['d1', 'postgres'] as const) for (const scene of [false, true]) describe(`${backend} ${scene ? 'scene' : 'single'} readInitial`, () => {
  async function using(run: (h: Harness) => Promise<void>) {
    const h = await setupInitialSubmission(backend, scene)
    try { await run(h) } finally { await h.close() }
  }
  /** 字面命令构造完整行，不从prepare/read返回值回填expected。 */
  function prepared() {
    const { now: created_at, ...fields } = initialPlan(scene)
    return { ...fields, phase: 'prepared', claim_token: null, request_id: null, result_meta: null,
      accepted_at: null, retired_at: null, scene_cost_cents: null, created_at, updated_at: created_at }
  }
  it('prepared及实际start/unknown/accepted完整原文本读取，十八表零写且不授再次HTTP', async () => {
    await using(async h => {
      const store = factory(h), plan = initialPlan(scene)
      expect((await store.prepare(plan)).kind).toBe('prepared')
      let expected: Record<string, unknown> = prepared()
      async function unchangedRead() {
        const before = await snapshot(h)
        expect(Object.keys(before)).toHaveLength(18)
        expect(await factory(h).readInitial('generation')).toEqual(expected)
        expect(await snapshot(h)).toEqual(before)
      }
      await unchangedRead()
      const command = { generation_id: 'generation', stage: plan.stage, plan_id: 'plan', claim_token: 'token', now: startedAt }
      const start = h.d1 ? createD1GenerationStartStore(h.d1) : createPostgresGenerationStartStore(h.pool!)
      expect((await start.startPrepared(command)).kind).toBe('started')
      expected = { ...expected, phase: 'inflight', claim_token: 'token', updated_at: startedAt }
      await unchangedRead()
      expect(await start.startPrepared(command)).toEqual({ kind: 'ineligible' })
      const unknown = h.d1 ? createD1SubmissionUnknownStore(h.d1) : createPostgresSubmissionUnknownStore(h.pool!)
      expect(await unknown.markUnknown(command)).toEqual({ kind: 'marked' })
      expected = { ...expected, phase: 'unknown' }
      await unchangedRead()
      const receipt = h.d1 ? createD1SubmissionReceiptStore(h.d1) : createPostgresSubmissionReceiptStore(h.pool!)
      const resultMeta = ' { "escaped":"\\n", "unicode":"图😀" }\n'
      expect(await receipt.recordReceipt({ generationId: 'generation', stage: plan.stage, planId: 'plan', claimToken: 'token',
        requestId: 'remote', resultMeta, now: acceptedAt })).toEqual({ kind: 'recorded' })
      expected = { ...expected, phase: 'accepted', request_id: 'remote', result_meta: resultMeta, accepted_at: acceptedAt, updated_at: acceptedAt }
      await unchangedRead()
    })
  }, 30000)
  it('真实注销后返回清敏感的退休责任墓碑，不因缺live来源隐藏历史', async () => {
    await using(async h => {
      const plan = initialPlan(scene), store = factory(h)
      expect((await store.prepare(plan)).kind).toBe('prepared')
      expect((await store.claim({ generation_id: 'generation', stage: plan.stage, plan_id: 'plan', claim_token: 'token', now: startedAt })).kind).toBe('claimed')
      const deletion = h.d1 ? createD1AccountDeletionStore(h.d1) : createPostgresAccountDeletionStore(h.pool!)
      await deletion.commit({ expected: await deletion.preflight('owner'), emailHash: 'owner-hash', now: acceptedAt })
      const before = await snapshot(h)
      expect(await h.database.first("SELECT id FROM generations WHERE id='generation'")).toBeNull()
      expect(await factory(h).readInitial('generation')).toEqual({ ...prepared(), phase: 'inflight', claim_token: 'token',
        endpoint: null, raw_body: null, continuation_body: null, result_meta: null, retired_at: acceptedAt, updated_at: acceptedAt })
      expect(await snapshot(h)).toEqual(before)
    })
  })
  it('无行及仅video返回null，异常字符参数绑定不串读，也不按来源状态过滤', async () => {
    await using(async h => {
      const store = factory(h)
      expect((await store.prepare(initialPlan(scene))).kind).toBe('prepared')
      await h.database.execute("UPDATE users SET status='banned' WHERE id='owner'")
      await h.database.execute("UPDATE uploads SET expired_at='2035' WHERE id='upload:owner'")
      await h.database.execute("UPDATE generations SET expired_at='2035' WHERE id='generation'")
      const before = await snapshot(h)
      expect(await store.readInitial('generation')).toEqual(prepared())
      for (const id of ['missing', "generation' OR 1=1 --图😀"]) expect(await store.readInitial(id)).toBeNull()
      expect(await snapshot(h)).toEqual(before)
      // 显式历史video行不属于初始责任；不把它读成可再次首提的single/scene。
      await h.database.execute("UPDATE generation_submissions SET stage='video',provider='yir',idempotency_key='video-key',continuation_body=NULL")
      const video = await snapshot(h)
      expect(await store.readInitial('generation')).toBeNull()
      expect(await snapshot(h)).toEqual(video)
    })
  })
  it('真实SELECT故障透传原Error及stack，不转为无行；恢复表名后十八表不变', async () => {
    await using(async h => {
      expect((await factory(h).prepare(initialPlan(scene))).kind).toBe('prepared')
      const before = await snapshot(h)
      await h.database.execute('ALTER TABLE generation_submissions RENAME TO read_hidden_submissions')
      const observed = observe(h)
      let failure: unknown
      try { await factory(observed.native).readInitial('generation') } catch (error) { failure = error }
      finally { await h.database.execute('ALTER TABLE read_hidden_submissions RENAME TO generation_submissions') }
      expect(failure).toBeInstanceOf(Error)
      expect(observed.errors).toHaveLength(1)
      expect(failure).toBe(observed.errors[0].error)
      expect(failure instanceof Error ? failure.stack : undefined).toBe(observed.errors[0].stack)
      expect(observed.errors[0].stack).toBeTruthy()
      expect(await snapshot(h)).toEqual(before)
    })
  })
})
