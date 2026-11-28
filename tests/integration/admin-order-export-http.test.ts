import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { createAdminOrderExportRoutes, createAdminReportRoutes } from '../../src/server/reports'
import { registerReportRoutes } from '../../src/server/platform/workers-reports'
import { describe, expect, it, vi } from 'vitest'
import { createD1AdminReportQueryStore, createPostgresAdminReportQueryStore, createD1AdminOrderExportQueryStore, createPostgresAdminOrderExportQueryStore } from '../../src/server/platform/database/admin-report-query-store'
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
async function setup(backend: BusinessBackend, defaults = false, complete = false) {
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
    await h.database.execute(`UPDATE orders SET created_at='2026-10-01T00:00:00.000Z',paid_at='2020',refunded_at=${p(1)} WHERE id=${p(2)}`, [id === 'usd' ? '2026-10-05' : null, id])
  }
  await h.database.execute("INSERT INTO users(id,email,signup_source,signup_medium,created_at) VALUES ('extra','extra@example.com','extra-signup','first','2026-10-02')")
  await h.database.execute("INSERT INTO visit_stats(day,source,medium,country,device,visits) VALUES ('2026-10-01','visits-only','web','US','desktop',9),('2026-10-02','visits-low','web','US','desktop',2)")
  const query = h.d1 ? createD1AdminReportQueryStore(h.d1) : createPostgresAdminReportQueryStore(h.pool!)
  await h.database.execute(`UPDATE orders SET source=${p(1)},medium=${p(2)},campaign=${p(3)},country=${p(4)},device=${p(5)} WHERE id='usd'`, ['=SUM(1,2)\n"quoted"', '+email', '-campaign', '@country', '\tdevice'])
  const orders = h.d1 ? createD1AdminOrderExportQueryStore(h.d1) : createPostgresAdminOrderExportQueryStore(h.pool!)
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
  else routes.route('/', complete ? createAdminReportRoutes<AppContext>({ reports: observe(query), orders: observe(orders) }) : createAdminOrderExportRoutes<AppContext>({ store: observe(orders) }))
  host.route('/admin', routes)
  const request = (path = '/orders.csv', user = 'admin', method = 'GET') => host.request(`${origin}/admin${path}`, {
    method, headers: { cookie: user ? `sid=${user}` : '', origin },
  }, (defaults ? { APP_ENV: 'development', DB: h.d1 } : {}) as unknown as Env)
  return { ...h, windows, request, calls: () => calls, error: () => ({ caught, original, stack }) }
}
const now = Date.parse('2026-10-31T00:00:00.000Z')
const header = 'id,email,provider,package_id,credits,amount_cents,currency,status,paid_amount_cents,paid_currency,refunded_amount_cents,refunded_credits,source,medium,campaign,country,device,provider_payment_id,created_at,paid_at,refunded_at'
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}后台订单CSV HTTP`, () => {
  it('GET/HEAD权限先于坏表与查询，撤权后立即拒绝', async () => {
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
  it('CSV原始BOM字节/CRLF/21列、公式保护与引号换行，NULL及下载头/HEAD', async () => {
    const h = await setup(backend), clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const response = await h.request(); expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('text/csv; charset=utf-8')
      expect(response.headers.get('content-disposition')).toBe(`attachment; filename="orders-${new Date().toISOString().slice(0, 10)}.csv"`)
      const bytes = new Uint8Array(await response.arrayBuffer())
      expect(Array.from(bytes.slice(0, 3))).toEqual([239, 187, 191])
      const text = new TextDecoder().decode(bytes.slice(3))
      const rows = text.slice(header.length+2)
      expect(text.startsWith(header+'\r\n')).toBe(true); expect(text.endsWith('\r\n')).toBe(true)
      expect(rows).toContain('usd,usd@example.com,mock,starter,10,100,USD,paid,100,USD,20,2,"\'=SUM(1,2)\n""quoted""",\'+email,\'-campaign,\'@country,\'\tdevice,payment:usd,2026-10-01T00:00:00.000Z,2020,2026-10-05\r\n')
      expect(rows).toContain('eur,eur@example.com,mock,starter,10,200,EUR,paid,200,EUR,0,0,paid,cpc,,,,payment:eur,2026-10-01T00:00:00.000Z,2020,\r\n')
      expect(h.windows).toEqual([['2026-10-01T00:00:00.000Z']])
      const head = await h.request(undefined, 'admin', 'HEAD')
      expect(head.status).toBe(200); expect(await head.text()).toBe(''); expect(head.headers.get('content-type')).toBe('text/csv; charset=utf-8')
    } finally { clock.mockRestore(); await h.close() }
  })
  it('空集原政策仅id表头，日期仍复用0/空/非法回30、负夹1、最大365', async () => {
    const h = await setup(backend), clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      for (const [input, days] of [['0', 30], ['', 30], ['invalid', 30], ['-3', 1], ['2tail', 2], ['999', 365]] as const) {
        const response = await h.request('/orders.csv?days='+input)
        expect(response.status).toBe(200)
        const expected = new Date(now-days*86400000).toISOString()
        expect(h.windows.at(-1)).toEqual([expected])
        if (days === 1 || days === 2) expect(new Uint8Array(await response.arrayBuffer())).toEqual(new TextEncoder().encode('\uFEFFid\r\n'))
      }
    } finally { clock.mockRestore(); await h.close() }
  })
  it('真实10001待付订单导出限10000，浏览器limit参数不能扩大', async () => {
    const h = await setup(backend), clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const rows = Array.from({ length: 10001 }, (_, i) => ({ id: `bulk${i}`, created_at: new Date(now-i*1000).toISOString() }))
      const source = h.d1 ? 'json_each(?) e' : 'json_to_recordset($1::json) AS e(id TEXT,created_at TEXT)'
      const id = h.d1 ? "json_extract(e.value,'$.id')" : 'e.id', created = h.d1 ? "json_extract(e.value,'$.created_at')" : 'e.created_at'
      await h.database.execute(`INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,created_at,updated_at)
        SELECT ${id},'admin','mock','starter',10,100,'USD',${created},'2026' FROM ${source}`, [JSON.stringify(rows)])
      const response = await h.request('/orders.csv?limit=20000')
      const text = new TextDecoder().decode(await response.arrayBuffer())
      expect(response.status).toBe(200); expect(text.split('\r\n')).toHaveLength(10002)
      expect(text).toContain('bulk0,admin@example.com'); expect(text).toContain('bulk9999,admin@example.com'); expect(text).not.toContain('bulk10000,admin@example.com')
    } finally { clock.mockRestore(); await h.close() }
  }, 30000)
  it('完整native组合两组能力PG无DB，两GET均先鉴权且无POST写入口', async () => {
    const h = await setup(backend, false, true)
    try {
      expect((await h.request('/reports')).status).toBe(200)
      expect((await h.request('/orders.csv')).status).toBe(200)
      for (const path of ['/reports', '/orders.csv']) {
        expect((await h.request(path, '', 'HEAD')).status).toBe(401)
        expect((await h.request(path, 'admin', 'POST')).status).toBe(404)
      }
    } finally { await h.close() }
  })
  it('真实数据库错误500保原对象stack，不作为空CSV下载', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE orders RENAME TO unavailable_table')
      expect((await h.request()).status).toBe(500)
      expect(h.error().caught).toBeInstanceOf(Error); expect(h.error().caught).toBe(h.error().original)
      expect((h.error().caught as Error).stack).toBe(h.error().stack); expect(h.error().stack).toBeTruthy()
    } finally { await h.close() }
  })
})
it('默认Workers完整原生组合，CSV每次GET/HEAD鉴权且保持报表可用', async () => {
  const h = await setup('d1', true)
  try {
    for (const method of ['GET', 'HEAD']) expect((await h.request(undefined, '', method)).status).toBe(401)
    expect((await h.request()).headers.get('content-type')).toBe('text/csv; charset=utf-8')
    expect((await h.request('/reports')).status).toBe(200)
  } finally { await h.close() }
})
