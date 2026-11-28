import { describe, expect, it } from 'vitest'
import { createD1AccountDeletionStore } from '../../src/server/platform/database/d1-account-deletion-store'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'

const now = '2035-05-01T00:00:00.000Z', old = '2030-01-01T00:00:00.000Z'
const factory = (native: Parameters<typeof observeRecoveryDriver>[0]) => native.d1
  ? createD1AccountDeletionStore(native.d1) : createPostgresAccountDeletionStore(native.pool!)
/** 可信SQL只准备已存在的计划，不冒称真实提交执行器已实现。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  try {
    await h.seed({ userId: 'owner', orderId: 'order', generationId: 'generation' })
    await h.seed({ userId: 'other', orderId: 'other-order', generationId: 'other-generation' })
    await h.database.execute("INSERT INTO sessions(id,user_id,created_at,expires_at) VALUES('owner-session','owner','old','later'),('other-session','other','old','later')")
    const plans: Array<Record<string, string | number | null>> = []
    for (const [id, user, stage, phase, retired] of [
      ['generation', 'owner', 'single', 'prepared', false],
      ['missing-inflight', 'owner', 'single', 'inflight', false],
      ['missing-unknown', 'owner', 'single', 'unknown', false],
      ['missing-scene', 'owner', 'scene', 'accepted', false],
      ['old-tombstone', 'owner', 'single', 'accepted', true],
      ['other-generation', 'other', 'single', 'accepted', false],
    ] as const) {
      const row = { generation_id: id, stage, plan_id: `plan:${id}`, user_id: user,
        provider: stage === 'scene' ? 'yir' : 'fal', schema_version: 1,
        endpoint: retired ? null : 'https://example.invalid?signature=fake', raw_body: retired ? null : '{"url":"fake-signed-input"}',
        auth_identity: 'credential-profile-v1', idempotency_key: stage === 'scene' ? `${id}:scene` : null,
        continuation_body: stage === 'scene' ? '{"frozen":"video"}' : null,
        scene_cost_cents: null, phase, claim_token: phase === 'prepared' ? null : `claim:${id}`,
        request_id: phase === 'accepted' ? `remote:${id}` : null,
        result_meta: phase === 'accepted' && !retired ? '{"signed_result":"fake"}' : null,
        accepted_at: phase === 'accepted' ? old : null, retired_at: retired ? old : null, created_at: old, updated_at: old }
      const columns = Object.keys(row)
      await h.database.execute(`INSERT INTO generation_submissions(${columns.join(',')}) VALUES (${columns.map((_, i) => h.d1 ? '?' : `$${i + 1}`).join(',')})`, Object.values(row))
      plans.push(row)
    }
    const snapshot = async (): Promise<Record<string, Record<string, unknown>[]>> => ({ ...await recoveryStoreSnapshot(h),
      generation_submissions: await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage') })
    return { h, plans, store: factory(h), snapshot }
  } catch (error) { await h.close(); throw error }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}注销提交计划退休`, () => {
  it('四phase及scene/缺失来源同事务清敏感，保原token与receipt/旧墓碑/他人隔离', async () => {
    const f = await setup(backend)
    try {
      const before = await f.snapshot()
      expect(Object.keys(before)).toHaveLength(18)
      await f.store.commit({ expected: await f.store.preflight('owner'), emailHash: 'owner-hash', now })
      const expected = {
        ...before,
        users: before.users.map(row => row.id === 'owner' ? { ...row, email: 'deleted+owner@deleted.invalid',
          name: null, avatar_url: null, google_sub: null, status: 'deleted' } : row),
        generations: before.generations.filter(row => row.user_id !== 'owner'),
        sessions: before.sessions.filter(row => row.user_id !== 'owner'),
        deleted_accounts: [{ email_hash: 'owner-hash', deleted_at: now }],
        credit_ledger: [...before.credit_ledger, { id: expect.stringMatching(/^led_/), user_id: 'owner', delta: 0,
          reason: 'account_deleted', ref_id: null, idempotency_key: 'account_deleted:owner', note: null, created_at: now }],
        generation_submissions: before.generation_submissions.map(row => row.user_id === 'owner' && row.retired_at === null
          ? { ...row, endpoint: null, raw_body: null, continuation_body: null, result_meta: null, retired_at: now, updated_at: now } : row),
      }
      expect(await f.snapshot()).toEqual(expected)
      expect(await f.h.database.query("SELECT * FROM generation_submissions WHERE user_id='owner'")).toHaveLength(5)
    } finally { await f.h.close() }
  })
  it('最终session删除真实CHECK故障保原对象stack，十七表及全部submission整体回滚', async () => {
    const f = await setup(backend)
    try {
      await f.h.database.execute('CREATE TABLE retirement_guard(ok INTEGER CONSTRAINT retirement_tail_check CHECK(ok=1))')
      if (f.h.d1) await f.h.database.execute('CREATE TRIGGER retirement_guard AFTER DELETE ON sessions BEGIN INSERT INTO retirement_guard VALUES(0); END')
      else {
        await f.h.database.execute('CREATE FUNCTION retirement_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO retirement_guard VALUES(0); RETURN OLD; END $$')
        await f.h.database.execute('CREATE TRIGGER retirement_guard AFTER DELETE ON sessions FOR EACH ROW EXECUTE FUNCTION retirement_guard()')
      }
      const observed = observeRecoveryDriver(f.h)
      const pgErrors: Array<{ error: unknown; stack: string | undefined }> = []
      // PG事务使用connect后的真实client，直接观测其query而不是仅包裹pool.query。
      const pool = f.h.pool ? new Proxy(f.h.pool, { get(target, key) {
        if (key !== 'connect') return Reflect.get(target, key, target)
        return async () => {
          const client = await target.connect()
          return new Proxy(client, { get(db, method) {
            const value = Reflect.get(db, method, db)
            if (method !== 'query') return typeof value === 'function' ? value.bind(db) : value
            return async (...args: unknown[]) => {
              try { return await Reflect.apply(value, db, args) }
              catch (error) { pgErrors.push({ error, stack: error instanceof Error ? error.stack : undefined }); throw error }
            }
          } })
        }
      } }) : undefined
      const store = factory(f.h.d1 ? observed.native : { d1: undefined, pool })
      const errors = f.h.d1 ? observed.errors : pgErrors
      const expected = await store.preflight('owner'), before = await f.snapshot()
      const failure = await store.commit({ expected, emailHash: 'owner-hash', now }).catch(error => error)
      expect(failure).toBeInstanceOf(Error)
      expect(failure).toBe(errors[0]!.error)
      if (!(failure instanceof Error)) throw new Error('Expected native retirement failure')
      expect(failure.stack).toBe(errors[0]!.stack); expect(failure.stack).toBeTruthy()
      expect(failure.message).toContain('retirement_tail_check')
      expect(await f.snapshot()).toEqual(before)
    } finally { await f.h.close() }
  })
})

/** 真正等待submission行锁时，注销已持有账户和生成锁，验证锁序而非比较调用次数。 */
it('PG注销先锁账户和生成，再等待提交计划，解锁后原子退休', async () => {
  const f = await setup('postgres'), blocker = await f.h.pool!.connect(), probe = await f.h.pool!.connect()
  let pending: Promise<unknown> | undefined
  try {
    const expected = await f.store.preflight('owner')
    await blocker.query('BEGIN')
    await blocker.query("SELECT plan_id FROM generation_submissions WHERE plan_id='plan:generation' FOR UPDATE")
    const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
    pending = f.store.commit({ expected, emailHash: 'owner-hash', now }).catch(error => error)
    let waiting = false
    for (let attempt = 0; attempt < 200; attempt++) {
      const result = await probe.query('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])
      if (result.rows.length) { waiting = true; break }
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(waiting).toBe(true)
    await expect(probe.query("SELECT id FROM users WHERE id='owner' FOR UPDATE NOWAIT")).rejects.toMatchObject({ code: '55P03' })
    await expect(probe.query("SELECT id FROM generations WHERE id='generation' FOR UPDATE NOWAIT")).rejects.toMatchObject({ code: '55P03' })
    await blocker.query('COMMIT')
    expect(await pending).toBeUndefined()
    expect(await f.h.database.first("SELECT retired_at,raw_body FROM generation_submissions WHERE plan_id='plan:generation'"))
      .toEqual({ retired_at: now, raw_body: null })
  } finally {
    await blocker.query('ROLLBACK'); blocker.release(); probe.release()
    if (pending) await pending
    await f.h.close()
  }
})
