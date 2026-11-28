import { describe, expect, it } from 'vitest'
import { createD1AdminReferralQueryStore, createPostgresAdminReferralQueryStore } from '../../src/server/platform/database/admin-referral-query-store'
import { createD1CreditTransactions } from '../../src/server/platform/database/d1-transactions'
import { createPostgresCreditTransactions } from '../../src/server/platform/database/postgres-transactions'
import type { CreditTransactionStep } from '../../src/server/platform/database/transactions'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const since = '2026-10-01T00:00:00.000Z'
/** 原生领域事务将奖励/回收和邀请状态一起建立，三账始终一致。 */
async function setup(backend: BusinessBackend, seeded = true) {
  const h = await createBusinessHarness(backend)
  const transactions = h.d1 ? createD1CreditTransactions(h.d1) : createPostgresCreditTransactions(h.pool!)
  const p = (i: number) => h.d1 ? '?' : `$${i}`
  const user = async (id: string) => {
    if (!await h.database.first(`SELECT id FROM users WHERE id=${p(1)}`, [id])) await h.database.execute(`INSERT INTO users(id,email,referral_code,created_at) VALUES (${p(1)},${p(2)},${p(3)},'2020')`, [id, `${id}@example.com`, `CODE${id}`])
  }
  const add = async (inviter: string, invitee: string, status: string, created: string, credits = 0) => {
    await user(inviter); await user(invitee)
    const financial = status === 'rewarded' || status === 'reversed'
    const steps: CreditTransactionStep[] = []
    if (financial) steps.push({ kind: 'ledger', entry: { userId: inviter, delta: credits, reason: 'referral', refId: invitee, idempotencyKey: `referral:${invitee}` } })
    if (status === 'reversed') steps.push({ kind: 'clawback', entry: { userId: inviter, maxAmount: credits, preferRefId: invitee, reason: 'referral_refund', refId: invitee, idempotencyKey: `referral_refund:${invitee}` } })
    steps.push({ kind: 'write', sql: `INSERT INTO referrals(invitee_id,inviter_id,status,reject_reason,reward_order_id,reward_credits,rewarded_at,reversed_at,created_at) VALUES (${Array.from({ length: 9 }, (_, i) => p(i + 1)).join(',')})`,
      parameters: [invitee, inviter, status, status === 'rejected' ? 'ip_limit' : null, financial ? invitee : null, financial ? credits : null, financial ? created : null, status === 'reversed' ? created : null, created] })
    await transactions.execute({ accountIds: [inviter], steps })
  }
  if (seeded) {
    await add('a', 'a1', 'rewarded', since, 7)
    await add('a', 'a2', 'reversed', '2026-10-02', 9)
    await add('a', 'a3', 'rejected', '2026-10-03')
    await add('b', 'b1', 'rewarded', '2026-10-04', 11)
    await add('b', 'b2', 'pending', '2026-10-08')
    await add('c', 'c1', 'rewarded', '2026-10-05', 13)
    await add('c', 'c2', 'pending', '2026-10-07')
    await add('old', 'old1', 'pending', '2026-09-30')
  }
  const store = h.d1 ? createD1AdminReferralQueryStore(h.d1) : createPostgresAdminReferralQueryStore(h.pool!)
  return { ...h, store, add }
}
/** 核对真实领域账务缓存、批次与流水，不以统计结果伪造余额。 */
async function balances(h: Awaited<ReturnType<typeof setup>>) {
  const users = await h.database.query<{ id: string; credits: number }>('SELECT id,credits FROM users')
  for (const user of users) {
    const marker = h.d1 ? '?' : '$1'
    const grants = await h.database.query<{ remaining: number }>(`SELECT remaining FROM credit_grants WHERE user_id=${marker}`, [user.id])
    const ledger = await h.database.query<{ delta: number }>(`SELECT delta FROM credit_ledger WHERE user_id=${marker}`, [user.id])
    expect(grants.reduce((sum, row) => sum + Number(row.remaining), 0)).toBe(Number(user.credits))
    expect(ledger.reduce((sum, row) => sum + Number(row.delta), 0)).toBe(Number(user.credits))
  }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}后台邀请统计`, () => {
  it('空集汇总全为数字零，不虚构排行', async () => {
    const h = await setup(backend, false)
    try { expect(await h.store.readStats(since)).toEqual({ leaders: [], recent: [], totals: { invited: 0, rewarded: 0, reversed: 0, rejected: 0, credits: 0 } }) } finally { await h.close() }
  })
  it('窗口含边界、排除旧记录，rewarded/invited/lastAt排序和camelCase原形状', async () => {
    const h = await setup(backend)
    try {
      const result = await h.store.readStats(since)
      expect(result.totals).toEqual({ invited: 7, rewarded: 3, reversed: 1, rejected: 1, credits: 31 })
      expect(result.leaders.map(row => row.userId)).toEqual(['a', 'b', 'c'])
      expect(result.leaders[0]).toEqual({ userId: 'a', email: 'a@example.com', code: 'CODEa', invited: 3, rewarded: 1, reversed: 1, rejected: 1, credits: 7, lastAt: '2026-10-03' })
      expect(result.recent[0]).toEqual({ inviteeId: 'b2', inviteeEmail: 'b2@example.com', inviterId: 'b', inviterEmail: 'b@example.com', status: 'pending', rejectReason: null, orderId: null, credits: null, createdAt: '2026-10-08' })
      expect(result.recent.map(row => row.status).sort()).toEqual(['pending', 'pending', 'rejected', 'reversed', 'rewarded', 'rewarded', 'rewarded'])
      expect((await h.store.readStats('')).totals.invited).toBe(8)
      expect((await h.store.readStats('2099')).totals.invited).toBe(0)
      expect((await h.store.readStats("2099' OR 1=1 --")).totals.invited).toBe(0)
      await balances(h)
    } finally { await h.close() }
  })
  it('超过50个邀请人/记录只限展示，totals完整且为number', async () => {
    const h = await setup(backend, false)
    try {
      for (let i = 0; i < 55; i++) await h.add(`leader${i}`, `invitee${i}`, 'pending', new Date(Date.parse(since) + i * 1000).toISOString())
      const result = await h.store.readStats(since)
      expect(result.leaders).toHaveLength(50); expect(result.recent).toHaveLength(50)
      expect(result.leaders[0]!.userId).toBe('leader54'); expect(result.leaders[49]!.userId).toBe('leader5')
      expect(result.totals).toEqual({ invited: 55, rewarded: 0, reversed: 0, rejected: 0, credits: 0 })
    } finally { await h.close() }
  })
  it('聚合超过int32时局部数字转换，不改全局驱动parser', async () => {
    const h = await setup(backend, false)
    try {
      await h.add('large1', 'buyer1', 'rewarded', since, 2000000000)
      await h.add('large2', 'buyer2', 'rewarded', since, 2000000000)
      const result = await h.store.readStats(since)
      expect(result.totals.credits).toBe(4000000000)
      expect(result.leaders.map(row => row.credits)).toEqual([2000000000, 2000000000])
      if (h.pool) expect(typeof (await h.pool.query('SELECT COUNT(*) AS count FROM referrals')).rows[0].count).toBe('string')
      await balances(h)
    } finally { await h.close() }
  })
  it('软删除用户仍INNER JOIN可见；合法物理删除级联后列表与总计同步移除', async () => {
    const h = await setup(backend, false)
    try {
      await h.add('inviter', 'invitee', 'pending', since)
      await h.database.execute("UPDATE users SET status='deleted' WHERE id IN ('inviter','invitee')")
      expect((await h.store.readStats(since)).recent[0]).toMatchObject({ inviterEmail: 'inviter@example.com', inviteeEmail: 'invitee@example.com' })
      await h.database.execute("DELETE FROM users WHERE id='invitee'")
      expect(await h.store.readStats(since)).toEqual({ leaders: [], recent: [], totals: { invited: 0, rewarded: 0, reversed: 0, rejected: 0, credits: 0 } })
    } finally { await h.close() }
  })
  for (const table of ['referrals', 'users']) it(`${table}真实查询错误保原driver对象stack`, async () => {
    const h = await setup(backend)
    try {
      await h.database.execute(`ALTER TABLE ${table} RENAME TO unavailable_table`)
      let original: unknown, stack: string | undefined
      const capture = (error: unknown) => { original = error; stack = error instanceof Error ? error.stack : undefined }
      const d1 = h.d1 && new Proxy(h.d1, { get(target, key) {
        if (key === 'prepare') return (sql: string) => {
          const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, { get(s, k) {
            if (k === 'bind') return (...values: unknown[]) => wrap(s.bind(...values))
            if (k === 'all' || k === 'first') return async () => { try { return await s[k]() } catch (error) { capture(error); throw error } }
            const value = Reflect.get(s, k); return typeof value === 'function' ? value.bind(s) : value
          } })
          try { return wrap(target.prepare(sql)) } catch (error) { capture(error); throw error }
        }
        const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value
      } })
      const pg = h.pool && { async query(sql: string, parameters?: unknown[]) {
        try { return await h.pool!.query(sql, parameters) } catch (error) { capture(error); throw error }
      } }
      const store = d1 ? createD1AdminReferralQueryStore(d1) : createPostgresAdminReferralQueryStore(pg!)
      const error: unknown = await store.readStats(since).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error); expect(error).toBe(original)
      expect((error as Error).stack).toBe(stack); expect(stack).toBeTruthy()
    } finally { await h.close() }
  })
})
