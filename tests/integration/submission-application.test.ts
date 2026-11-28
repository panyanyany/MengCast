import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { createD1SubmissionApplicationStore } from '../../src/server/platform/database/d1-submission-application-store'
import { createPostgresSubmissionApplicationStore } from '../../src/server/platform/database/postgres-submission-application-store'
import { createD1GenerationSubmissionStore } from '../../src/server/platform/database/d1-generation-submission-store'
import { createPostgresGenerationSubmissionStore } from '../../src/server/platform/database/postgres-generation-submission-store'
import { createD1GenerationStartStore } from '../../src/server/platform/database/d1-generation-start-store'
import { createPostgresGenerationStartStore } from '../../src/server/platform/database/postgres-generation-start-store'
import { createD1SubmissionReceiptStore } from '../../src/server/platform/database/d1-submission-receipt-store'
import { createPostgresSubmissionReceiptStore } from '../../src/server/platform/database/postgres-submission-receipt-store'
import { initialPlan, setupInitialSubmission } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'

type Harness = Awaited<ReturnType<typeof setupInitialSubmission>>
type Native = { d1?: D1Database; pool?: { connect(): Promise<PoolClient> } }
const factory = (h: Native) => h.d1 ? createD1SubmissionApplicationStore(h.d1) : createPostgresSubmissionApplicationStore(h.pool!)
const acceptedAt = '2035-06-03T00:00:00.000Z'
const now = '2035-06-04T00:00:00.000Z'
/** 每次比较真实十八表，不用actual应用结果构造期望。 */
async function snapshot(h: Harness): Promise<Record<string, Record<string, unknown>[]>> {
  return { ...await recoveryStoreSnapshot(h), generation_submissions: await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage') }
}
/** 只观察真实驱动错误，不改变SQL或其返回；PG显式代理实际client.query。 */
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
for (const backend of ['d1', 'postgres'] as const) for (const scene of [false, true]) describe(`${backend} ${scene ? 'scene' : 'single'} accepted应用`, () => {
  const resultMeta = scene
    ? ' { "stage":"scene", "generationId":"generation", "durationSeconds":5, "sourceVideoUrl":"https://frozen.example/video", "webhookUrl":"https://frozen.example/callback", "prompt":null }\n'
    : ' { "statusUrl":"https://frozen.example/status", "responseUrl":"https://frozen.example/result" }\n'
  async function using(run: (h: Harness, command: { generationId: string; stage: 'single' | 'scene'; planId: string; claimToken: string; now: string }) => Promise<void>) {
    const h = await setupInitialSubmission(backend, scene)
    try {
      const plan = initialPlan(scene)
      const store = h.d1 ? createD1GenerationSubmissionStore(h.d1) : createPostgresGenerationSubmissionStore(h.pool!)
      expect((await store.prepare(plan)).kind).toBe('prepared')
      const start = h.d1 ? createD1GenerationStartStore(h.d1) : createPostgresGenerationStartStore(h.pool!)
      expect((await start.startPrepared({ generation_id: 'generation', stage: plan.stage, plan_id: 'plan', claim_token: 'token', now: acceptedAt })).kind).toBe('started')
      const receipt = h.d1 ? createD1SubmissionReceiptStore(h.d1) : createPostgresSubmissionReceiptStore(h.pool!)
      expect(await receipt.recordReceipt({ generationId: 'generation', stage: plan.stage, planId: 'plan', claimToken: 'token', requestId: 'remote', resultMeta, now: acceptedAt })).toEqual({ kind: 'recorded' })
      await run(h, { generationId: 'generation', stage: plan.stage, planId: 'plan', claimToken: 'token', now })
    } finally { await h.close() }
  }
  it('仅四字段按原收据文本应用，完整资格existing重放零写且两账户三账保持', async () => {
    await using(async (h, command) => {
      const before = await snapshot(h)
      expect(Object.keys(before)).toHaveLength(18)
      expect(await factory(h).applyAccepted(command)).toEqual({ kind: 'applied' })
      const expected = { ...before, generations: before.generations.map(row => row.id === 'generation'
        ? { ...row, provider_request_id: 'remote', provider_meta: resultMeta, started_at: acceptedAt, updated_at: now } : row) }
      expect(await snapshot(h)).toEqual(expected)
      expect(await factory(h).applyAccepted({ ...command, now: '2036' })).toEqual({ kind: 'existing' })
      expect(await snapshot(h)).toEqual(expected)
      for (const [userId, generationId] of [['owner', 'generation'], ['other', 'other-generation']]) {
        expect(await h.read({ userId, orderId: 'missing', generationId })).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
      }
    })
  })
  it('started_at等于接受时间可首次应用，冲突旧时间禁止覆盖', async () => {
    for (const timestamp of [acceptedAt, '2030']) await using(async (h, command) => {
      await h.database.execute(`UPDATE generations SET started_at='${timestamp}' WHERE id='generation'`)
      const before = await snapshot(h)
      expect(await factory(h).applyAccepted(command)).toEqual({ kind: timestamp === acceptedAt ? 'applied' : 'not_matched' })
      expect(await snapshot(h)).toEqual(timestamp === acceptedAt
        ? { ...before, generations: before.generations.map(row => row.id === 'generation' ? { ...row, provider_request_id: 'remote', provider_meta: resultMeta, started_at: acceptedAt, updated_at: now } : row) } : before)
    })
  })
  it('错误身份与所有live资格失效不写回，accepted责任保持', async () => {
    for (const alreadyApplied of [false, true]) for (const sql of ["DELETE FROM generations WHERE id='generation'", "DELETE FROM uploads WHERE id='upload:owner'",
      "UPDATE users SET status='banned' WHERE id='owner'", "UPDATE users SET status='deleted' WHERE id='owner'",
      "UPDATE uploads SET user_id='other' WHERE id='upload:owner'", "UPDATE uploads SET write_state='pending' WHERE id='upload:owner'",
      "UPDATE uploads SET expired_at='2035' WHERE id='upload:owner'", "UPDATE generations SET provider='mock' WHERE id='generation'",
      "UPDATE generations SET status='succeeded' WHERE id='generation'", "UPDATE generations SET status='failed' WHERE id='generation'",
      "UPDATE generations SET attempts=2 WHERE id='generation'", "UPDATE generations SET refunded=1 WHERE id='generation'",
      "UPDATE generations SET removed_at='2035' WHERE id='generation'", "UPDATE generations SET expired_at='2035' WHERE id='generation'",
      "UPDATE generation_submissions SET user_id='other'", "UPDATE generation_submissions SET plan_id='other'",
      "UPDATE generation_submissions SET retired_at='2035',endpoint=NULL,raw_body=NULL,continuation_body=NULL,result_meta=NULL"]) await using(async (h, command) => {
      if (alreadyApplied) expect(await factory(h).applyAccepted(command)).toEqual({ kind: 'applied' })
      await h.database.execute(sql)
      const before = await snapshot(h)
      expect(await factory(h).applyAccepted(command)).toEqual({ kind: 'not_matched' })
      expect(await snapshot(h)).toEqual(before)
    })
    await using(async (h, command) => {
      const before = await snapshot(h)
      for (const patch of [{ generationId: 'missing' }, { planId: 'wrong' }, { claimToken: 'wrong' }, { stage: scene ? 'single' as const : 'scene' as const }]) {
        expect(await factory(h).applyAccepted({ ...command, ...patch })).toEqual({ kind: 'not_matched' })
        expect(await snapshot(h)).toEqual(before)
      }
    })
  }, 60000)
  it('非accepted计划不授应用，后继推进或metadata/时间差异不能冒existing', async () => {
    for (const sql of ["UPDATE generation_submissions SET phase='prepared',claim_token=NULL,request_id=NULL,result_meta=NULL,accepted_at=NULL",
      "UPDATE generation_submissions SET phase='inflight',request_id=NULL,result_meta=NULL,accepted_at=NULL",
      "UPDATE generation_submissions SET phase='unknown',request_id=NULL,result_meta=NULL,accepted_at=NULL",
      "UPDATE generations SET provider_request_id='video-stage',provider_meta='{\"stage\":\"video\"}' WHERE id='generation'",
      "UPDATE generations SET provider_request_id='remote',provider_meta='{}' WHERE id='generation'"]) await using(async (h, command) => {
      await h.database.execute(sql)
      const before = await snapshot(h)
      expect(await factory(h).applyAccepted(command)).toEqual({ kind: 'not_matched' })
      expect(await snapshot(h)).toEqual(before)
    })
    await using(async (h, command) => {
      expect(await factory(h).applyAccepted(command)).toEqual({ kind: 'applied' })
      await h.database.execute("UPDATE generations SET started_at='2030' WHERE id='generation'")
      const before = await snapshot(h)
      expect(await factory(h).applyAccepted(command)).toEqual({ kind: 'not_matched' })
      expect(await snapshot(h)).toEqual(before)
    })
  }, 30000)
  it('真实CHECK和UNIQUE尾错误原对象/stack透传且十八表整退', async () => {
    for (const fault of ['check', 'unique']) await using(async (h, command) => {
      if (fault === 'unique') {
        await h.database.execute("UPDATE generations SET provider_request_id='remote' WHERE id='other-generation'")
        await h.database.execute('CREATE UNIQUE INDEX application_request_unique ON generations(provider_request_id)')
      } else {
        await h.database.execute('CREATE TABLE application_tail(ok INTEGER CHECK(ok=1))')
        if (h.d1) await h.database.execute('CREATE TRIGGER application_check AFTER UPDATE ON generations BEGIN INSERT INTO application_tail VALUES(0); END')
        else {
          await h.database.execute('CREATE FUNCTION application_check() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO application_tail VALUES(0); RETURN NEW; END $$')
          await h.database.execute('CREATE TRIGGER application_check AFTER UPDATE ON generations FOR EACH ROW EXECUTE FUNCTION application_check()')
        }
      }
      const before = await snapshot(h), observed = observe(h)
      let failure: unknown
      try { await factory(observed.native).applyAccepted(command) } catch (error) { failure = error }
      expect(failure).toBeInstanceOf(Error)
      expect(observed.errors).toHaveLength(1)
      expect(failure).toBe(observed.errors[0].error)
      expect(failure instanceof Error ? failure.stack : undefined).toBe(observed.errors[0].stack)
      expect(observed.errors[0].stack).toBeTruthy()
      expect(await snapshot(h)).toEqual(before)
    })
  })
})
