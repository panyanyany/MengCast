import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { createAdminReferralRoutes } from '../../src/server/referrals'
import { registerReferralAdminRoutes } from '../../src/server/platform/workers-referrals'
import { describe, expect, it, vi } from 'vitest'
import { createD1AdminReferralQueryStore, createPostgresAdminReferralQueryStore } from '../../src/server/platform/database/admin-referral-query-store'
import { createD1CreditTransactions } from '../../src/server/platform/database/d1-transactions'
import { createPostgresCreditTransactions } from '../../src/server/platform/database/postgres-transactions'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const origin = 'http://localhost'
/** 真实会话与管理事务；PG宿主无DB，默认Workers单独回归。 */
async function setup(backend: BusinessBackend, defaults = false) {
  const h = await createBusinessHarness(backend)
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  await h.database.execute("INSERT INTO users(id,email,role,created_at) VALUES ('admin','admin@example.com','admin','2020'),('member','member@example.com','user','2020')")
  for (const userId of ['admin', 'member']) await sessions.create({ id: await sha256Hex(userId), userId, expiresAt: '2099', createdAt: '2026', userAgent: null, ip: null })
  const transactions = h.d1 ? createD1CreditTransactions(h.d1) : createPostgresCreditTransactions(h.pool!)
  const p = (i: number) => h.d1 ? '?' : `$${i}`
  for (const [id, created, status] of [['i1', '2026-10-01T00:00:00.000Z', 'rewarded'], ['i2', '2026-09-30T23:59:59.999Z', 'pending'], ['i3', '2026-10-30T00:00:00.000Z', 'pending'], ['i4', '2026-10-29T00:00:00.000Z', 'pending']]) {
    await h.database.execute(`INSERT INTO users(id,email,created_at) VALUES (${p(1)},${p(2)},'2020')`, [id, `${id}@example.com`])
    await transactions.execute({ accountIds: ['admin'], steps: [
      ...(status === 'rewarded' ? [{ kind: 'ledger' as const, entry: { userId: 'admin', delta: 7, reason: 'referral' as const, refId: id, idempotencyKey: `referral:${id}` } }] : []),
      { kind: 'write', sql: `INSERT INTO referrals(invitee_id,inviter_id,status,reward_order_id,reward_credits,created_at) VALUES (${p(1)},'admin',${p(2)},${p(3)},${p(4)},${p(5)})`, parameters: [id, status, status === 'rewarded' ? id : null, status === 'rewarded' ? 7 : null, created] },
    ] })
  }
  const query = h.d1 ? createD1AdminReferralQueryStore(h.d1) : createPostgresAdminReferralQueryStore(h.pool!)
  const windows: string[] = []
  let caught: unknown, original: unknown, stack: string | undefined, calls = 0
  const observe = <T extends object>(value: T): T => new Proxy(value, { get(target, key) {
    const method = Reflect.get(target, key)
    return typeof method === 'function' ? async (...args: unknown[]) => {
      calls++; windows.push(args[0] as string)
      try { return await method.apply(target, args) } catch (error) { original = error; stack = error instanceof Error ? error.stack : undefined; throw error }
    } : method
  } })
  const host = new Hono<AppContext>()
  host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' }, (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  host.use('*', async (c, next) => {
    c.set('authentication', { sessions, signup, adminEmails: [], readLoginSettings: async () => ({ signupBonusCredits: 0, signupBonusValidDays: 0, referralRewardCredits: 0 }) })
    if (c.req.method === 'POST' && c.req.header('origin') !== origin) throw new ApiError(403, 'bad_origin')
    c.set('user', await loadSessionUser(c)); await next()
  })
  const routes = new Hono<AppContext>()
  if (defaults) registerReferralAdminRoutes(routes)
  else routes.route('/', createAdminReferralRoutes<AppContext>({ store: observe(query) }))
  host.route('/admin', routes)
  const request = (path = '/referrals', user = 'admin', method = 'GET') => host.request(`${origin}/admin${path}`, {
    method, headers: { cookie: user ? `sid=${user}` : '', origin },
  }, (defaults ? { APP_ENV: 'development', DB: h.d1 } : {}) as unknown as Env)
  return { ...h, windows, request, calls: () => calls, error: () => ({ caught, original, stack }) }
}
const now = Date.parse('2026-10-31T00:00:00.000Z')
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}后台邀请HTTP`, () => {
  it('GET/HEAD匿名401及普通403先于坏表和原生查询', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE referrals RENAME TO unavailable_table')
      for (const method of ['GET', 'HEAD']) {
        expect((await h.request(undefined, '', method)).status).toBe(401)
        expect((await h.request(undefined, 'member', method)).status).toBe(403)
      }
      expect(h.calls()).toBe(0)
    } finally { await h.close() }
  })
  it('默认30天含边界，完整camelCase/数字/NULL响应与实际奖励一致', async () => {
    const h = await setup(backend), clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const response = await h.request(); expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        leaders: [{ userId: 'admin', email: 'admin@example.com', code: null, invited: 3, rewarded: 1, reversed: 0, rejected: 0, credits: 7, lastAt: '2026-10-30T00:00:00.000Z' }],
        recent: [
          { inviteeId: 'i3', inviteeEmail: 'i3@example.com', inviterId: 'admin', inviterEmail: 'admin@example.com', status: 'pending', rejectReason: null, orderId: null, credits: null, createdAt: '2026-10-30T00:00:00.000Z' },
          { inviteeId: 'i4', inviteeEmail: 'i4@example.com', inviterId: 'admin', inviterEmail: 'admin@example.com', status: 'pending', rejectReason: null, orderId: null, credits: null, createdAt: '2026-10-29T00:00:00.000Z' },
          { inviteeId: 'i1', inviteeEmail: 'i1@example.com', inviterId: 'admin', inviterEmail: 'admin@example.com', status: 'rewarded', rejectReason: null, orderId: 'i1', credits: 7, createdAt: '2026-10-01T00:00:00.000Z' },
        ], totals: { invited: 3, rewarded: 1, reversed: 0, rejected: 0, credits: 7 },
      })
      expect(h.windows).toEqual(['2026-10-01T00:00:00.000Z'])
      expect(await h.database.first("SELECT credits FROM users WHERE id='admin'")).toEqual({ credits: 7 })
      const head = await h.request(undefined, 'admin', 'HEAD')
      expect(head.status).toBe(200); expect(await head.text()).toBe('')
    } finally { clock.mockRestore(); await h.close() }
  })
  it('正数/0/负数/非法文本及parseInt后缀保原窗口政策，不新增校验', async () => {
    const h = await setup(backend), clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      for (const [days, count, since] of [['1', 1, '2026-10-30T00:00:00.000Z'], ['1tail', 1, '2026-10-30T00:00:00.000Z'], ['0', 4, ''], ['-3', 4, ''], ['invalid', 4, ''], ['', 4, '']] as const) {
        const response = await h.request('/referrals?days='+days)
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({ totals: { invited: count } })
        expect(h.windows.at(-1)).toBe(since)
      }
    } finally { clock.mockRestore(); await h.close() }
  })
  it('真实数据库故障500保原对象stack，不作为空统计成功', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE referrals RENAME TO unavailable_table')
      expect((await h.request()).status).toBe(500)
      expect(h.error().caught).toBeInstanceOf(Error); expect(h.error().caught).toBe(h.error().original)
      expect((h.error().caught as Error).stack).toBe(h.error().stack); expect(h.error().stack).toBeTruthy()
    } finally { await h.close() }
  })
})
it('默认Workers逐请求装配D1，days零读取全部记录', async () => {
  const h = await setup('d1', true)
  try {
    const response = await h.request('/referrals?days=0')
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ totals: { invited: 4, rewarded: 1, credits: 7 } })
  } finally { await h.close() }
})
