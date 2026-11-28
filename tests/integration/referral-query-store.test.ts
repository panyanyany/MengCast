import { afterEach, describe, expect, it, vi } from 'vitest'
import { ensureReferralCode, referralSummary } from '../../src/server/platform/workers-referrals'
import { ReferralCodeCollisionError } from '../../src/server/referral-query-store'
import { createD1ReferralQueryStore, createPostgresReferralQueryStore } from '../../src/server/platform/database/referral-query-store'
import type { Pool } from 'pg'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

afterEach(() => vi.restoreAllMocks())

/** 只观测真实 D1 UPDATE 的尝试和原异常，SQL 与触发器仍由 SQLite 执行。 */
function observeD1(db: D1Database) {
  let attempts = 0
  let firstError: unknown
  let lastError: unknown
  let stack: string | undefined
  const observed = new Proxy(db, { get(target, key) {
    if (key === 'prepare') return (sql: string) => {
      const statement = target.prepare(sql)
      if (!sql.startsWith('UPDATE users SET referral_code')) return statement
      return new Proxy(statement, { get(prepared, property) {
        if (property === 'bind') return (...args: unknown[]) => {
          const bound = prepared.bind(...args)
          return new Proxy(bound, { get(command, method) {
            const value = Reflect.get(command, method)
            if (method === 'first' || method === 'run') return async (...values: unknown[]) => {
              attempts++
              try { return await Reflect.apply(value, command, values) } catch (error) {
                lastError = error
                firstError ??= error
                stack ??= error instanceof Error ? error.stack : undefined
                throw error
              }
            }
            return typeof value === 'function' ? value.bind(command) : value
          } })
        }
        const value = Reflect.get(prepared, property)
        return typeof value === 'function' ? value.bind(prepared) : value
      } })
    }
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  return { db: observed, attempts: () => attempts, error: () => firstError, last: () => lastError, stack: () => stack }
}

it('旧 D1 入口对未知真实 UNIQUE 只能尝试一次，并保留首次原异常', async () => {
  const h = await createBusinessHarness('d1')
  try {
    await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('u','u@example.com','2026-10-27')")
    await h.database.execute('CREATE TABLE unrelated(value TEXT UNIQUE)')
    await h.database.execute("INSERT INTO unrelated VALUES ('occupied')")
    await h.database.execute(`CREATE TRIGGER unknown_referral_unique BEFORE UPDATE OF referral_code ON users
      BEGIN INSERT INTO unrelated VALUES ('occupied'); END`)
    const observed = observeD1(h.d1!)
    const error = await ensureReferralCode(observed.db, 'u').catch((failure: unknown) => failure)
    expect(observed.attempts()).toBe(1)
    expect(error).toBe(observed.error())
    expect(error).toMatchObject({ stack: observed.stack() })
    expect(await h.database.first('SELECT referral_code FROM users')).toEqual({ referral_code: null })
  } finally { await h.close() }
})

/** PG 使用真实驱动，记录每次写入错误的对象身份和尝试次数。 */
function observePostgres(pool: Pool) {
  let attempts = 0
  let firstError: unknown
  let lastError: unknown
  let stack: string | undefined
  const store = createPostgresReferralQueryStore({ async query(sql, parameters) {
    if (sql.startsWith('UPDATE users SET referral_code')) attempts++
    try { return await pool.query(sql, parameters) } catch (error) {
      firstError ??= error
      lastError = error
      stack ??= error instanceof Error ? error.stack : undefined
      throw error
    }
  } })
  return { store, attempts: () => attempts, error: () => firstError, last: () => lastError, stack: () => stack }
}

/** 只有数据库原生能力，候选码在测试中显式控制，不替换领域结果。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('u','u@example.com','2026-10-27'),('other','other@example.com','2026-10-27')")
  const d1 = h.d1 ? observeD1(h.d1) : null
  const observed = d1 ? { ...d1, store: createD1ReferralQueryStore(d1.db) } : observePostgres(h.pool!)
  return { ...h, observed, store: observed.store }
}

/** 固定随机源只决定候选；碰撞、唯一约束和条件更新仍由真实数据库决定。 */
function candidates(...values: number[]) {
  let index = 0
  vi.spyOn(crypto, 'getRandomValues').mockImplementation((array) => {
    if (array instanceof Uint8Array) array.fill(values[Math.min(index++, values.length - 1)])
    return array
  })
}

describe.each(['d1', 'postgres'] as const)('%s 邀请码与汇总原生能力', (backend) => {
  it('同账户并发只认领一个赢家，已有码不再写，缺失账户明确拒绝', async () => {
    const h = await setup(backend)
    try {
      const codes = await Promise.all(Array.from({ length: 8 }, () => ensureReferralCode(h.store, 'u')))
      expect(new Set(codes).size).toBe(1)
      expect(codes[0]).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/)
      const before = h.observed.attempts()
      expect(await h.store.claimCode('u', 'BBBBBBBB')).toBe(codes[0])
      expect(h.observed.attempts()).toBe(before)
      await expect(h.store.claimCode('missing', 'AAAAAAAA')).rejects.toThrow('user not found: missing')
    } finally { await h.close() }
  })

  it('不同用户同时认领相同码只有一方成功，碰撞 cause 为真实唯一错误', async () => {
    const h = await setup(backend)
    try {
      const results = await Promise.allSettled(['u', 'other'].map(id => h.store.claimCode(id, 'AAAAAAAA')))
      expect(results.filter(row => row.status === 'fulfilled')).toHaveLength(1)
      const rejected = results.find(row => row.status === 'rejected')
      expect(rejected?.reason).toBeInstanceOf(ReferralCodeCollisionError)
      expect(rejected?.reason.cause).toBe(h.observed.error())
      const loser = (await h.database.first<{ id: string }>('SELECT id FROM users WHERE referral_code IS NULL'))!.id
      expect(await h.store.claimCode(loser, 'BBBBBBBB')).toBe('BBBBBBBB')
    } finally { await h.close() }
  })

  it.each([false, true])('精确碰撞重选且最多三次，耗尽=%s', async (exhausted) => {
    const h = await setup(backend)
    try {
      await h.database.execute("UPDATE users SET referral_code='AAAAAAAA' WHERE id='other'")
      candidates(...(exhausted ? [0] : [0, 1]))
      if (exhausted) {
        const error = await ensureReferralCode(h.store, 'u').catch((failure: unknown) => failure)
        expect(error).toBe(h.observed.last())
        expect(h.observed.attempts()).toBe(3)
      } else {
        expect(await ensureReferralCode(h.store, 'u')).toBe('BBBBBBBB')
        expect(h.observed.attempts()).toBe(2)
      }
    } finally { await h.close() }
  })

  it.each(['check', 'unique'])('未知%s只尝试一次，保留原对象与堆栈及未分配状态', async (kind) => {
    const h = await setup(backend)
    try {
      await h.database.execute(kind === 'check' ? 'CREATE TABLE unrelated(value INTEGER CONSTRAINT unknown_referral_check CHECK(value=1))' : 'CREATE TABLE unrelated(value INTEGER UNIQUE)')
      if (kind === 'unique') await h.database.execute('INSERT INTO unrelated VALUES(0)')
      if (h.d1) {
        await h.database.execute('CREATE TRIGGER unknown_referral BEFORE UPDATE OF referral_code ON users BEGIN INSERT INTO unrelated VALUES(0); END')
      } else {
        await h.database.execute(`CREATE FUNCTION unknown_referral() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN INSERT INTO unrelated VALUES(0); RETURN NEW; END; $$`)
        await h.database.execute('CREATE TRIGGER unknown_referral BEFORE UPDATE OF referral_code ON users FOR EACH ROW EXECUTE FUNCTION unknown_referral()')
      }
      const error = await ensureReferralCode(h.store, 'u').catch((failure: unknown) => failure)
      expect(h.observed.attempts()).toBe(1)
      expect(error).toBe(h.observed.error())
      expect(error).toMatchObject({ stack: h.observed.stack() })
      expect(await h.database.query('SELECT referral_code FROM users')).toEqual([{ referral_code: null }, { referral_code: null }])
    } finally { await h.close() }
  })

  it('汇总涵盖全部邀请，仅 rewarded 计奖励，空集为数字零且隔离其它邀请人', async () => {
    const h = await setup(backend)
    try {
      expect(await referralSummary(h.store, 'u')).toEqual({ invited: 0, rewarded: 0, credits: 0 })
      for (const [i, status] of ['pending', 'rewarded', 'reversed', 'rejected', 'rewarded'].entries()) {
        await h.database.execute(`INSERT INTO users(id,email,created_at) VALUES ('invitee${i}','invitee${i}@example.com','2026-10-27')`)
        await h.database.execute(`INSERT INTO referrals(invitee_id,inviter_id,status,reward_credits,created_at)
          VALUES ('invitee${i}','${i === 4 ? 'other' : 'u'}','${status}',7,'2026-10-27')`)
      }
      expect(await referralSummary(h.store, 'u')).toEqual({ invited: 4, rewarded: 1, credits: 7 })
      if (h.d1) expect(await referralSummary(h.d1, 'u')).toEqual({ invited: 4, rewarded: 1, credits: 7 })
      expect(await referralSummary(h.store, 'other')).toEqual({ invited: 1, rewarded: 1, credits: 7 })
    } finally { await h.close() }
  })
})
