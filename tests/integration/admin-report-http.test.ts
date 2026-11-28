import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { createAdminReportQueryRoutes } from '../../src/server/reports'
import { registerReportRoutes } from '../../src/server/platform/workers-reports'
import { describe, expect, it, vi } from 'vitest'
import { createD1AdminReportQueryStore, createPostgresAdminReportQueryStore } from '../../src/server/platform/database/admin-report-query-store'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { createD1RefundStore } from '../../src/server/platform/database/d1-refund-store'
import { createPostgresRefundStore } from '../../src/server/platform/database/postgres-refund-store'
import { processPaymentEvent } from '../../src/server/orders'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const origin = 'http://localhost'
/** 真实会话与支付退款；PG宿主无DB，默认Workers单独回归。 */
async function setup(backend: BusinessBackend, defaults = false) {
  const h = await createBusinessHarness(backend)
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  await h.database.execute("INSERT INTO users(id,email,role,created_at) VALUES ('admin','admin@example.com','admin','2020'),('member','member@example.com','user','2020')")
  for (const userId of ['admin', 'member']) await sessions.create({ id: await sha256Hex(userId), userId, expiresAt: '2099', createdAt: '2026', userAgent: null, ip: null })
  const payment = { store: createPaymentStore(h.d1 ? { backend: 'd1', database: h.d1 } : { backend: 'postgres', pool: h.pool! }),
    refunds: h.d1 ? createD1RefundStore(h.d1) : createPostgresRefundStore(h.pool!),
    siteDomain: 'local', expectedProductId: () => null, referralCredits: async () => 0, notifyPaid: async () => {} }
  const p = (i: number) => h.d1 ? '?' : `$${i}`
  for (const [id, amount, currency] of [['usd', 100, 'USD'], ['eur', 200, 'EUR'], ['usd2', 50, 'USD']] as const) {
    await h.seed({ userId: id, orderId: id, generationId: id })
    await h.database.execute(`UPDATE users SET created_at='2026-10-01T00:00:00.000Z',signup_source='signup-only',signup_medium='first' WHERE id=${p(1)}`, [id])
    await h.database.execute(`UPDATE orders SET amount_cents=${p(1)},currency=${p(2)},source='paid',medium='cpc' WHERE id=${p(3)}`, [amount, currency, id])
    await processPaymentEvent(payment, 'mock', { kind: 'paid', eventId: `paid:${id}`, eventType: 'paid', orderId: id, providerOrderId: null,
      providerPaymentId: `payment:${id}`, paidAmount: String(amount / 100), paidCurrency: currency, paidAmountCents: amount }, '{}')
    if (id === 'usd') await processPaymentEvent(payment, 'mock', { kind: 'refunded', eventId: 'refund:usd', eventType: 'refunded', orderId: id,
      providerPaymentId: `payment:${id}`, refundId: 'refund:usd', refundAmountCents: 20, originalAmountCents: 100 }, '{}')
    await h.database.execute(`UPDATE orders SET paid_at='2026-10-01T00:00:00.000Z' WHERE id=${p(1)}`, [id])
  }
  await h.database.execute("INSERT INTO users(id,email,signup_source,signup_medium,created_at) VALUES ('extra','extra@example.com','extra-signup','first','2026-10-02')")
  await h.database.execute("INSERT INTO visit_stats(day,source,medium,country,device,visits) VALUES ('2026-10-01','visits-only','web','US','desktop',9),('2026-10-02','visits-low','web','US','desktop',2)")
  const query = h.d1 ? createD1AdminReportQueryStore(h.d1) : createPostgresAdminReportQueryStore(h.pool!)
  const windows: unknown[][] = []
  let caught: unknown, original: unknown, stack: string | undefined, calls = 0
  const observe = <T extends object>(value: T): T => new Proxy(value, { get(target, key) {
    const method = Reflect.get(target, key)
    return typeof method === 'function' ? async (...args: unknown[]) => {
      calls++; windows.push(args)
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
  if (defaults) registerReportRoutes(routes)
  else routes.route('/', createAdminReportQueryRoutes<AppContext>({ store: observe(query) }))
  host.route('/admin', routes)
  const request = (path = '/reports', user = 'admin', method = 'GET') => host.request(`${origin}/admin${path}`, {
    method, headers: { cookie: user ? `sid=${user}` : '', origin },
  }, (defaults ? { APP_ENV: 'development', DB: h.d1 } : {}) as unknown as Env)
  return { ...h, windows, request, calls: () => calls, error: () => ({ caught, original, stack }) }
}
const now = Date.parse('2026-10-31T00:00:00.000Z')
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}经营报表HTTP`, () => {
  it('GET/HEAD匿名401及普通403先于统计，撤销角色下次请求立即生效', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE orders RENAME TO unavailable_table')
      for (const method of ['GET', 'HEAD']) {
        expect((await h.request(undefined, '', method)).status).toBe(401)
        expect((await h.request(undefined, 'member', method)).status).toBe(403)
      }
      await h.database.execute("UPDATE users SET role='user' WHERE id='admin'")
      expect((await h.request()).status).toBe(403); expect(h.calls()).toBe(0)
    } finally { await h.close() }
  })
  it('真实十聚合保持完整响应，多币种来源数值合并及订单/注册/访问优先排序', async () => {
    const h = await setup(backend), clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const response = await h.request(); expect(response.status).toBe(200)
      const result = await response.json() as Record<string, unknown>
      expect(result).toEqual({ days: 30, since: '2026-10-01T00:00:00.000Z',
        funnel: { visits: 11, signups: 4, checkout: 3, paid: 3, generated: 3 },
        daily: expect.arrayContaining([{ day: '2026-10-01', currency: 'USD', orders: 2, cents: 130 }, { day: '2026-10-01', currency: 'EUR', orders: 1, cents: 200 }]),
        sources: [
          { key: 'paid / cpc', visits: 0, signups: 0, orders: 3, cents: { EUR: 200, USD: 130 } },
          { key: 'signup-only / first', visits: 0, signups: 3, orders: 0, cents: {} },
          { key: 'extra-signup / first', visits: 0, signups: 1, orders: 0, cents: {} },
          { key: 'visits-only / web', visits: 9, signups: 0, orders: 0, cents: {} },
          { key: 'visits-low / web', visits: 2, signups: 0, orders: 0, cents: {} },
        ],
        byCountry: expect.arrayContaining([{ key: 'unknown', currency: 'EUR', orders: 1, cents: 200, refunded_cents: 0 }, { key: 'unknown', currency: 'USD', orders: 2, cents: 130, refunded_cents: 20 }]),
        byProvider: expect.arrayContaining([{ key: 'mock', currency: 'EUR', orders: 1, cents: 200, refunded_cents: 0 }, { key: 'mock', currency: 'USD', orders: 2, cents: 130, refunded_cents: 20 }]),
        byPackage: expect.arrayContaining([{ key: 'starter', currency: 'EUR', orders: 1, cents: 200, refunded_cents: 0 }, { key: 'starter', currency: 'USD', orders: 2, cents: 130, refunded_cents: 20 }]),
        refunds: expect.arrayContaining([{ currency: 'EUR', gross_cents: 200, refunded_cents: 0, refunded_orders: 0, orders: 1 }, { currency: 'USD', gross_cents: 150, refunded_cents: 20, refunded_orders: 1, orders: 2 }]),
      })
      expect(h.windows).toEqual([['2026-10-01T00:00:00.000Z', '2026-10-01']])
      const head = await h.request(undefined, 'admin', 'HEAD'); expect(head.status).toBe(200); expect(await head.text()).toBe('')
    } finally { clock.mockRestore(); await h.close() }
  })
  it('原sinceFor缺省/0/空/NaN回30、负夹1、最大365及parseInt同一时点', async () => {
    const h = await setup(backend), clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      for (const [input, days] of [[undefined, 30], ['0', 30], ['', 30], ['NaN', 30], ['-4', 1], ['2tail', 2], ['999', 365]] as const) {
        const expected = new Date(now-days*86400000).toISOString()
        const response = await h.request(input === undefined ? '/reports' : '/reports?days='+input)
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({ days, since: expected })
        expect(h.windows.at(-1)).toEqual([expected, expected.slice(0, 10)])
      }
    } finally { clock.mockRestore(); await h.close() }
  })
  it('native只读factory不挂旧CSV或写入口，也不触及D1 fallback', async () => {
    const h = await setup(backend)
    try {
      expect((await h.request('/orders.csv')).status).toBe(404)
      expect((await h.request('/reports', 'admin', 'POST')).status).toBe(404); expect(h.calls()).toBe(0)
    } finally { await h.close() }
  })
  it('真实数据库故障500保原对象stack，不作为空报表', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE visit_stats RENAME TO unavailable_table')
      expect((await h.request()).status).toBe(500)
      expect(h.error().caught).toBeInstanceOf(Error); expect(h.error().caught).toBe(h.error().original)
      expect((h.error().caught as Error).stack).toBe(h.error().stack); expect(h.error().stack).toBeTruthy()
    } finally { await h.close() }
  })
})
it('默认Workers逐请求装配原生报表，旧CSV独立adapter仍注册', async () => {
  const h = await setup('d1', true), clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  try {
    const response = await h.request(); expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ days: 30, funnel: { visits: 11, paid: 3 }, sources: expect.arrayContaining([{ key: 'paid / cpc', visits: 0, signups: 0, orders: 3, cents: { EUR: 200, USD: 130 } }]) })
    const csv = await h.request('/orders.csv'); expect(csv.status).toBe(200); expect(csv.headers.get('Content-Type')).toContain('text/csv')
  } finally { clock.mockRestore(); await h.close() }
})
