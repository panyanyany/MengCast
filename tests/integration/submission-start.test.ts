import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { createD1GenerationStartStore } from '../../src/server/platform/database/d1-generation-start-store'
import { createPostgresGenerationStartStore } from '../../src/server/platform/database/postgres-generation-start-store'
import { createD1GenerationSubmissionStore } from '../../src/server/platform/database/d1-generation-submission-store'
import { createPostgresGenerationSubmissionStore } from '../../src/server/platform/database/postgres-generation-submission-store'
import { initialPlan, setupInitialSubmission } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'

type Harness = Awaited<ReturnType<typeof setupInitialSubmission>>
type Native = { d1?: D1Database; pool?: { connect(): Promise<PoolClient> } }
const factory = (h: Native) => h.d1 ? createD1GenerationStartStore(h.d1) : createPostgresGenerationStartStore(h.pool!)
const initial = (h: Native) => h.d1 ? createD1GenerationSubmissionStore(h.d1) : createPostgresGenerationSubmissionStore(h.pool!)
const now = '2035-06-03T00:00:00.000Z'
/** 比较完整十八业务表；D1内部断言表另核末空，不混作业务行。 */
async function snapshot(h: Harness): Promise<Record<string, Record<string, unknown>[]>> {
  return { ...await recoveryStoreSnapshot(h), generation_submissions:
    await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage') }
}
/** 原生驱动透明观察，尾失败应保留同一Error及stack。 */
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
for (const backend of ['d1', 'postgres'] as const) for (const scene of [false, true]) describe(`${backend} ${scene ? 'scene' : 'single'} atomic start`, () => {
  async function using(run: (h: Harness, command: { generation_id: string; stage: 'single' | 'scene'; plan_id: string; claim_token: string; now: string }) => Promise<void>) {
    const h = await setupInitialSubmission(backend, scene)
    try {
      const plan = initialPlan(scene)
      expect((await initial(h).prepare(plan)).kind).toBe('prepared')
      await run(h, { generation_id: plan.generation_id, stage: plan.stage, plan_id: plan.plan_id, claim_token: 'start-token', now })
      if (h.d1) expect(await h.database.query('SELECT * FROM generation_start_guard')).toEqual([])
    } finally { await h.close() }
  }
  it('唯一启动同时改变两行，保留started_at及财务，重放不授HTTP', async () => {
    await using(async (h, command) => {
      const before = await snapshot(h)
      expect(Object.keys(before)).toHaveLength(18)
      const result = await factory(h).startPrepared(command)
      expect(result.kind).toBe('started')
      const expected = { ...before,
        generations: before.generations.map(row => row.id === 'generation' ? { ...row, status: 'processing', attempts: 1, updated_at: now } : row),
        generation_submissions: before.generation_submissions.map(row => ({ ...row, phase: 'inflight', claim_token: 'start-token', updated_at: now })) }
      expect(await snapshot(h)).toEqual(expected)
      if (result.kind === 'started') expect(result.row).toEqual(expected.generation_submissions[0])
      for (const token of ['start-token', 'other-token']) expect(await factory(h).startPrepared({ ...command, claim_token: token })).toEqual({ kind: 'ineligible' })
      expect(await snapshot(h)).toEqual(expected)
      expect(await h.read({ userId: 'owner', orderId: 'missing', generationId: 'generation' }))
        .toMatchObject({ balance: 10, ledger: 10, grants: 10, generation: 'processing' })
    })
  })
  it('无计划、错误身份、旧claim及旧任务不授执行资格', async () => {
    for (const mutation of ["DELETE FROM generations WHERE id='generation'", "DELETE FROM generation_submissions", "UPDATE generation_submissions SET plan_id='different'",
      "UPDATE generation_submissions SET user_id='other'", "UPDATE generations SET provider='mock' WHERE id='generation'",
      "UPDATE generations SET status='processing'", "UPDATE generations SET attempts=1"]) await using(async (h, command) => {
      await h.database.execute(mutation)
      const before = await snapshot(h)
      expect(await factory(h).startPrepared(command)).toEqual({ kind: 'ineligible' })
      expect(await snapshot(h)).toEqual(before)
    })
    await using(async (h, command) => {
      expect((await initial(h).claim(command)).kind).toBe('claimed')
      const before = await snapshot(h)
      expect(await factory(h).startPrepared(command)).toEqual({ kind: 'ineligible' })
      expect(await snapshot(h)).toEqual(before)
    })
  }, 30_000)
  it('owner/upload/来源资格每次复核且不改已有计划', async () => {
    for (const mutation of ["UPDATE users SET status='banned' WHERE id='owner'",
      "DELETE FROM uploads WHERE id='upload:owner'", "UPDATE uploads SET user_id='other' WHERE id='upload:owner'",
      "UPDATE uploads SET write_state='pending' WHERE id='upload:owner'", "UPDATE uploads SET expired_at='2035' WHERE id='upload:owner'",
      "UPDATE generations SET refunded=1", "UPDATE generations SET removed_at='2035'", "UPDATE generations SET expired_at='2035'",
      "UPDATE generations SET provider_request_id='already-paid'"]) await using(async (h, command) => {
      await h.database.execute(mutation)
      const before = await snapshot(h)
      expect(await factory(h).startPrepared(command)).toEqual({ kind: 'ineligible' })
      expect(await snapshot(h)).toEqual(before)
    })
  }, 30_000)
  it('unknown/accepted/退休事实不可重新启动，错误token不冒充重放授权', async () => {
    for (const mutation of [
      "UPDATE generation_submissions SET phase='unknown',claim_token='old-token'",
      "UPDATE generation_submissions SET phase='accepted',claim_token='old-token',request_id='remote',result_meta='{}',accepted_at='2035'",
      "UPDATE generation_submissions SET retired_at='2035',endpoint=NULL,raw_body=NULL,continuation_body=NULL,result_meta=NULL",
    ]) await using(async (h, command) => {
      await h.database.execute(mutation)
      const before = await snapshot(h)
      expect(await factory(h).startPrepared(command)).toEqual({ kind: 'ineligible' })
      expect(await snapshot(h)).toEqual(before)
    })
  })
  it('首write尾错误整退；D1历史guard残留明确失败不清', async () => {
    await using(async (h, command) => {
      if (h.d1) await h.database.execute(`CREATE TRIGGER start_first AFTER UPDATE ON generation_submissions BEGIN SELECT RAISE(ABORT,'start-first'); END`)
      else {
        await h.database.execute(`CREATE FUNCTION start_first() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'start-first'; END $$`)
        await h.database.execute('CREATE TRIGGER start_first AFTER UPDATE ON generation_submissions FOR EACH ROW EXECUTE FUNCTION start_first()')
      }
      const before = await snapshot(h), observer = observe(h)
      let caught: unknown
      try { await factory(observer.native).startPrepared(command) } catch (error) { caught = error }
      expect(caught).toBeInstanceOf(Error)
      expect(observer.errors).toHaveLength(1)
      expect(caught).toBe(observer.errors[0].error)
      expect(caught instanceof Error ? caught.stack : undefined).toBe(observer.errors[0].stack)
      expect(await snapshot(h)).toEqual(before)
    })
    if (backend === 'd1') {
      const h = await setupInitialSubmission(backend, scene)
      try {
        const plan = initialPlan(scene)
        await initial(h).prepare(plan)
        await h.database.execute('INSERT INTO generation_start_guard(ok) VALUES (1)')
        const before = await snapshot(h)
        await expect(factory(h).startPrepared({ generation_id: plan.generation_id, stage: plan.stage,
          plan_id: plan.plan_id, claim_token: 'token', now })).rejects.toThrow('generation_start_snapshot_guard')
        expect(await snapshot(h)).toEqual(before)
        expect(await h.database.query('SELECT * FROM generation_start_guard')).toEqual([{ ok: 1 }])
      } finally { await h.close() }
    }
  })
  it('第二写被IGNORE/NULL抑制必须整退第一写', async () => {
    await using(async (h, command) => {
      if (h.d1) await h.database.execute(`CREATE TRIGGER start_ignore BEFORE UPDATE ON generations BEGIN SELECT RAISE(IGNORE); END`)
      else {
        await h.database.execute(`CREATE FUNCTION start_ignore() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$`)
        await h.database.execute('CREATE TRIGGER start_ignore BEFORE UPDATE ON generations FOR EACH ROW EXECUTE FUNCTION start_ignore()')
      }
      const before = await snapshot(h)
      await expect(factory(h).startPrepared(command)).rejects.toThrow(h.d1 ? 'generation_start_snapshot_guard' : 'Generation start state invariant failed')
      expect(await snapshot(h)).toEqual(before)
    })
  })
  it('第二写原driver尾失败透传同Error/stack，完整十八表整退', async () => {
    await using(async (h, command) => {
      if (h.d1) await h.database.execute(`CREATE TRIGGER start_tail AFTER UPDATE ON generations BEGIN SELECT RAISE(ABORT,'start-tail'); END`)
      else {
        await h.database.execute(`CREATE FUNCTION start_tail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'start-tail'; END $$`)
        await h.database.execute('CREATE TRIGGER start_tail AFTER UPDATE ON generations FOR EACH ROW EXECUTE FUNCTION start_tail()')
      }
      const before = await snapshot(h), observer = observe(h)
      let caught: unknown
      try { await factory(observer.native).startPrepared(command) } catch (error) { caught = error }
      expect(caught).toBeInstanceOf(Error)
      expect(observer.errors).toHaveLength(1)
      expect(caught).toBe(observer.errors[0].error)
      expect((caught as Error).stack).toBe(observer.errors[0].stack)
      expect(await snapshot(h)).toEqual(before)
    })
  })
})
