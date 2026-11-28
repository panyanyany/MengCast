import { expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { verifyCleanupRefund, type CleanupRefundDependencies } from '../../src/server/cleanup-refund'
import { createPostgresCleanupRefundIdentityStore } from '../../src/server/platform/database/cleanup-refund-identity-store'
import { createPostgresGenerationFailureStore } from '../../src/server/platform/database/postgres-generation-failure-store'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { createPostgresGenerationAccessStore } from '../../src/server/platform/database/generation-access-store'
import { setupCleanupRefundFixture, refundCleanupFixture, deleteCleanupFixture } from './cleanup-refund-service-contract'
import { missingRefundSnapshot } from './missing-generation-refund-contract'

type Fixture = Awaited<ReturnType<typeof setupCleanupRefundFixture>>
type Snapshot = Awaited<ReturnType<typeof missingRefundSnapshot>>
type Pool = { connect(): Promise<PoolClient> }
type Action = (pool: Pool, otherCommitted: Promise<void>) => Promise<unknown>
const now = '2035-01-03T00:00:00.000Z'
const command = { generationId: 'source', code: 'content_removed', message: 'Removed after a takedown request', now }

/** 每次逻辑借用均观察真实事务结束和release；物理连接留给finally统一归还。 */
function tracked(client: PoolClient, beforeCommit?: () => Promise<void>) {
  let connected = 0, released = 0, committed = 0, active = false
  const proxy = new Proxy(client, { get(target, key) {
    if (key === 'release') return () => {
      expect(active).toBe(true)
      active = false
      released++
    }
    if (key === 'query') return async (sql: string, parameters?: unknown[]) => {
      if (sql === 'COMMIT' && committed === 0) await beforeCommit?.()
      const result = await target.query(sql, parameters)
      if (sql === 'COMMIT') committed++
      return result
    }
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  return {
    pool: { async connect() {
      expect(active).toBe(false)
      connected++
      active = true
      return proxy
    } },
    assertReleased() {
      expect(connected).toBeGreaterThan(0)
      expect(released).toBe(connected)
      expect(committed).toBe(connected)
      expect(active).toBe(false)
    },
  }
}

/** 只设观测失败上限，不用时间流逝证明事务等待或提交。 */
async function bounded<T>(task: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Cleanup refund transaction missed its SQL gate')), 5000)
    })])
  } finally { clearTimeout(timer) }
}

/** PID链来自真实PG锁管理器；提前完成不能充当等待证据。 */
async function blocked(f: Fixture, waiter: number, holder: number, task: Promise<unknown>) {
  let stop = false
  const observation = (async () => {
    for (let i = 0; i < 100 && !stop; i++) {
      const result = await f.h.pool!.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [holder, waiter])
      if (result.rows[0].blocked) return
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    if (!stop) throw new Error('Expected cleanup refund PostgreSQL lock wait')
  })()
  try {
    await Promise.race([observation, task.then(() => { throw new Error('Second action ended without observed wait') })])
  } finally { stop = true }
}

/** 首事务SQL已执行但尚未COMMIT；观测第二连接依赖后放门，后读可等待对方实际完成。 */
async function compete(f: Fixture, first: Action, second: Action) {
  const a = await f.h.pool!.connect(), b = await f.h.pool!.connect()
  let release: () => void = () => {}, reached: () => void = () => {}
  let firstDone: () => void = () => {}, secondDone: () => void = () => {}
  const gate = new Promise<void>(resolve => { release = resolve })
  const atCommit = new Promise<void>(resolve => { reached = resolve })
  const firstCommitted = new Promise<void>(resolve => { firstDone = resolve })
  const secondCommitted = new Promise<void>(resolve => { secondDone = resolve })
  const left = tracked(a, async () => { reached(); await gate }), right = tracked(b)
  let firstTask: Promise<unknown> | undefined, secondTask: Promise<unknown> | undefined
  try {
    const holder = (await a.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    const waiter = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    firstTask = first(left.pool, secondCommitted).finally(firstDone).catch((error: unknown) => error)
    await bounded(Promise.race([atCommit, firstTask.then(() => { throw new Error('First action missed actual COMMIT gate') })]))
    secondTask = second(right.pool, firstCommitted).finally(secondDone).catch((error: unknown) => error)
    await blocked(f, waiter, holder, secondTask)
    release()
    const result = await Promise.all([firstTask, secondTask])
    left.assertReleased()
    right.assertReleased()
    return result
  } finally {
    // 所有门先解开，等待已启动动作自行提交或回滚，再归还两条物理连接。
    release()
    firstDone()
    secondDone()
    await Promise.allSettled([firstTask, secondTask])
    a.release()
    b.release()
  }
}

/** 始终使用真实持久capture目标；准备缺行必须先真退款，再沿用户终态DELETE。 */
async function fixture(mode: 'present' | 'missing' | 'terminal') {
  const f = await setupCleanupRefundFixture('postgres')
  try {
    await f.h.database.execute("UPDATE users SET name='本人',avatar_url='avatar',google_sub='owner-google' WHERE id='owner'")
    await f.h.database.execute(`INSERT INTO sessions(id,user_id,expires_at,created_at) VALUES
      ('owner-session','owner','2099','2035'),('owner-second','owner','2099','2035'),('other-session','other','2099','2035')`)
    await f.h.database.execute(`INSERT INTO email_outbox(id,dedupe_key,template,to_email,user_id,next_attempt_at,created_at) VALUES
      ('owner-mail','owner-mail','generation_failed','owner@example.com','owner','2035','2035'),
      ('other-mail','other-mail','generation_failed','other@example.com','other','2035','2035')`)
    await f.h.database.execute(`INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,
      credits_per_month,amount_cents,currency,status,cancel_at_period_end,created_at,updated_at)
      VALUES ('subscription','owner','mock','remote','plan','month',10,100,'USD','active',1,'2035','2035')`)
    if (mode !== 'present') await refundCleanupFixture(f.h, f.target)
    if (mode === 'missing') await deleteCleanupFixture(f.h, f.target)
    return f
  } catch (error) {
    await f.h.close()
    throw error
  }
}

/** 只在后读前等对方真实完成，不替换身份行、fail结果或历史查询。 */
function service(f: Fixture, failures: boolean[]): Action {
  return async (pool, otherCommitted) => {
    const identity = createPostgresCleanupRefundIdentityStore(f.h.pool!)
    const failure = createPostgresGenerationFailureStore(pool)
    let reads = 0
    const dependencies: CleanupRefundDependencies = {
      identity: { async readIdentity(id, userId) {
        if (++reads === 2) await otherCommitted
        return identity.readIdentity(id, userId)
      } },
      failure: { async fail(c) {
        const changed = await failure.fail(c)
        failures.push(changed)
        return changed
      } },
      history: failure,
    }
    return verifyCleanupRefund(dependencies, f.target, now)
  }
}

/** 真实退款的唯一允许差异；稳定业务键只对应一笔流水，原分配全保留。 */
function refunded(before: Snapshot): Snapshot {
  return { ...before,
    users: before.users.map(row => row.id === 'owner' ? { ...row, credits: Number(row.credits) + 10 } : row),
    generations: before.generations.map(row => row.id === 'source' ? { ...row, status: 'failed', refunded: 1,
      error_code: command.code, error_message: command.message, completed_at: now, updated_at: now } : row),
    credit_grants: before.credit_grants.map(row => row.user_id === 'owner' ? { ...row, remaining: Number(row.remaining) + 10 } : row),
    credit_ledger: [...before.credit_ledger, { id: expect.stringMatching(/^led_/), user_id: 'owner', delta: 10,
      reason: 'generation_refund', ref_id: 'source', idempotency_key: 'generation_refund:source', note: command.code, created_at: now }],
  }
}

/** 注销只回收当时真实剩余；匿名化、墓碑、会话及邮件删除与其他表精确对照。 */
function deleted(before: Snapshot): Snapshot {
  const grants = before.credit_grants.filter(row => row.user_id === 'owner' && Number(row.remaining) > 0)
  const balance = grants.reduce((sum, row) => sum + Number(row.remaining), 0)
  return { ...before,
    users: before.users.map(row => row.id === 'owner' ? { ...row, credits: 0, email: 'deleted+owner@deleted.invalid',
      name: null, avatar_url: null, google_sub: null, status: 'deleted' } : row),
    generations: before.generations.filter(row => row.user_id !== 'owner'),
    uploads: before.uploads.filter(row => row.user_id !== 'owner'),
    sessions: before.sessions.filter(row => row.user_id !== 'owner'),
    email_outbox: before.email_outbox.filter(row => row.user_id !== 'owner'),
    credit_grants: before.credit_grants.map(row => row.user_id === 'owner' ? { ...row, remaining: 0 } : row),
    credit_ledger: [...before.credit_ledger, { id: expect.stringMatching(/^led_/), user_id: 'owner', delta: -balance,
      reason: 'account_deleted', ref_id: null, idempotency_key: 'account_deleted:owner', note: null, created_at: now }],
    credit_allocations: [...before.credit_allocations, ...grants.map(row => ({ ledger_key: 'account_deleted:owner', grant_id: row.id, amount: row.remaining }))],
    deleted_accounts: [{ email_hash: 'cleanup-race-owner', deleted_at: now }],
  }
}

/** 全部业务行精确比较，随机流水只宽容ID格式；每个账户三账仍相等。 */
async function assertSnapshot(f: Fixture, expected: Snapshot) {
  const actual = await missingRefundSnapshot(f.h)
  for (const snapshot of [actual, expected]) {
    snapshot.credit_ledger.sort((a, b) => String(a.idempotency_key).localeCompare(String(b.idempotency_key)))
    snapshot.credit_allocations.sort((a, b) => String(a.ledger_key).localeCompare(String(b.ledger_key)) || String(a.grant_id).localeCompare(String(b.grant_id)))
  }
  expect(actual).toEqual(expected)
  for (const user of actual.users) {
    expect(actual.credit_ledger.filter(row => row.user_id === user.id).reduce((sum, row) => sum + Number(row.delta), 0)).toBe(Number(user.credits))
    expect(actual.credit_grants.filter(row => row.user_id === user.id).reduce((sum, row) => sum + Number(row.remaining), 0)).toBe(Number(user.credits))
  }
}

for (const mode of ['present', 'missing'] as const) {
  for (const first of ['service', 'account'] as const) it(`${mode}与注销：${first}先持账户锁，真实等待并提交后核完整退款与回收`, async () => {
    const f = await fixture(mode)
    try {
      const expected = await createPostgresAccountDeletionStore(f.h.pool!).preflight('owner')
      const account: Action = pool => createPostgresAccountDeletionStore(pool).commit({ expected, emailHash: 'cleanup-race-owner', now })
      const before = await missingRefundSnapshot(f.h), failures: boolean[] = []
      const verify = service(f, failures)
      const results = await compete(f, first === 'service' ? verify : account, first === 'service' ? account : verify)
      expect(results[first === 'service' ? 0 : 1]).toBe('account_deleted')
      expect(results[first === 'account' ? 0 : 1]).toBeUndefined()
      expect(failures).toEqual(mode === 'missing' ? [] : [first === 'service'])
      await assertSnapshot(f, deleted(mode === 'present' && first === 'service' ? refunded(before) : before))
    } finally { await f.h.close() }
  }, 30_000)
}

for (const first of ['service', 'native'] as const) it(`另一原生fail与服务：${first}先提交，退款键唯一且败者完整proof不再入账`, async () => {
  const f = await fixture('present')
  try {
    const before = await missingRefundSnapshot(f.h), failures: boolean[] = []
    const native: Action = pool => createPostgresGenerationFailureStore(pool).fail(command)
    const verify = service(f, failures)
    const results = await compete(f, first === 'service' ? verify : native, first === 'service' ? native : verify)
    expect(results[first === 'service' ? 0 : 1]).toBe('refunded')
    expect(results[first === 'native' ? 0 : 1]).toBe(first === 'native')
    expect(failures).toEqual([first === 'service'])
    const expected = refunded(before)
    await assertSnapshot(f, expected)
    expect(await verify(f.h.pool!, Promise.resolve())).toBe('refunded')
    await assertSnapshot(f, expected)
  } finally { await f.h.close() }
}, 30_000)

for (const first of ['service', 'delete'] as const) it(`真实已退款终态DELETE与服务：${first}先锁任务，无锁环且缺行仍核历史`, async () => {
  const f = await fixture('terminal')
  try {
    const before = await missingRefundSnapshot(f.h), failures: boolean[] = []
    const deletion: Action = async pool => {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const access = createPostgresGenerationAccessStore(client)
        expect(await access.findOwned('source', 'owner')).toMatchObject({ status: 'failed', refunded: 1 })
        expect(await access.deleteOwned({ generationId: 'source', userId: 'owner', now })).toBe(true)
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally { client.release() }
    }
    const verify = service(f, failures)
    const results = await compete(f, first === 'service' ? verify : deletion, first === 'service' ? deletion : verify)
    expect(results[first === 'service' ? 0 : 1]).toBe('refunded')
    expect(results[first === 'delete' ? 0 : 1]).toBeUndefined()
    expect(failures).toEqual([false])
    const expected = { ...before, generations: before.generations.filter(row => row.id !== 'source') }
    await assertSnapshot(f, expected)
    expect(await verify(f.h.pool!, Promise.resolve())).toBe('refunded')
    await assertSnapshot(f, expected)
  } finally { await f.h.close() }
}, 30_000)
