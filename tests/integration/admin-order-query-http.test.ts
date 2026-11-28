import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { describe, expect, it } from 'vitest'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import { createAdminOrderQueryRoutes } from '../../src/server/admin-routes/orders'
import { adminOrderRoutes } from '../../src/server/platform/workers-admin-orders-routes'
import { createD1AdminOrderQueryStore, createPostgresAdminOrderQueryStore } from '../../src/server/platform/database/admin-order-query-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import { createD1CreditTransactions } from '../../src/server/platform/database/d1-transactions'
import { createPostgresCreditTransactions } from '../../src/server/platform/database/postgres-transactions'
import type { AdminOrderDetail, AdminOrderListRow } from '../../src/server/admin-order-query-store'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const origin = 'http://localhost'
/** PG宿主只注入真实能力而无Env.DB；身份从实际Cookie哈希会话读取。 */
async function setup(backend: BusinessBackend, legacy = false) {
  const h = await createBusinessHarness(backend)
  const p = (i: number) => h.d1 ? '?' : `$${i}`
  await h.database.execute("INSERT INTO users(id,email,role,created_at) VALUES ('admin','admin@example.com','admin','2026'),('member','Mixed@example.com','user','2026')")
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  for (const userId of ['admin', 'member']) await sessions.create({ id: await sha256Hex(userId), userId, expiresAt: '2099', createdAt: '2026', userAgent: null, ip: null })
  for (let i = 0; i < 52; i++) await h.database.execute(`INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,status,provider_payment_id,provider_order_id,created_at,updated_at)
    VALUES (${Array.from({ length: 12 }, (_, j) => p(j + 1)).join(',')})`,
  [`order-${i}`, i % 2 ? 'admin' : 'member', i % 2 ? 'dodo' : 'mock', 'starter', 5, 100, 'USD', i % 2 ? 'paid' : 'pending', `payment-${i}`, `remote-${i}`, `2030-01-01T00:00:${String(i).padStart(2, '0')}`, '2026'])
  const transactions = h.d1 ? createD1CreditTransactions(h.d1) : createPostgresCreditTransactions(h.pool!)
  await transactions.execute({ accountIds: ['member'], steps: [{ kind: 'ledger', entry: { userId: 'member', delta: 5, reason: 'purchase', refId: 'order-0', idempotencyKey: 'fixture:order-http' } }] })
  await h.database.execute("INSERT INTO payment_events VALUES ('event','mock','event','paid','order-0','failed','diagnostic','PRIVATE_CUSTOMER','2026')")
  await h.database.execute("INSERT INTO admin_audit VALUES ('audit','deleted-admin','order.reconcile','order','order-0','{}','2026')")
  await h.database.execute("INSERT INTO email_outbox(id,dedupe_key,template,to_email,params,next_attempt_at,created_at) VALUES ('email','purchase:order-0','payment_received','member@example.com','PRIVATE_PARAMS','2026','2026')")
  const store = h.d1 ? createD1AdminOrderQueryStore(h.d1) : createPostgresAdminOrderQueryStore(h.pool!)
  let caught: unknown, original: unknown
  const list = store.listOrders, detail = store.findOrderDetail
  store.listOrders = async c => { try { return await list(c) } catch (error) { original = error; throw error } }
  store.findOrderDetail = async id => { try { return await detail(id) } catch (error) { original = error; throw error } }
  const host = new Hono<AppContext>()
  host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
    (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  host.use('*', async (c, next) => {
    c.set('authentication', { sessions, signup, adminEmails: [], readLoginSettings: async () => ({ signupBonusCredits: 0, signupBonusValidDays: 0, referralRewardCredits: 0 }) })
    if (c.req.method !== 'GET' && c.req.header('origin') !== origin) throw new ApiError(403, 'bad_origin')
    c.set('user', await loadSessionUser(c))
    await next()
  })
  host.route('/admin', legacy ? adminOrderRoutes : createAdminOrderQueryRoutes<AppContext>(store))
  const request = (path: string, user = 'admin', method = 'GET', requestOrigin = origin) => host.request(origin + '/admin' + path, {
    method, headers: { origin: requestOrigin, cookie: user ? `sid=${user}` : '' },
  }, (legacy ? { APP_ENV: 'development', DB: h.d1 } : { APP_ENV: 'development' }) as Env)
  const orders = async (query = '') => (await (await request('/orders' + query)).json() as { orders: AdminOrderListRow[] }).orders
  return { ...h, request, orders, caught: () => caught, original: () => original }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}订单查询真实HTTP`, () => {
  it('管理员跨用户列表50条分页，status/provider/q绑定筛选保留原行字段', async () => {
    const h = await setup(backend)
    try {
      expect(await h.orders()).toHaveLength(50)
      expect((await h.orders())[0]).toMatchObject({ id: 'order-51', user_id: 'admin', user_email: 'admin@example.com', amount_cents: 100 })
      expect((await h.orders('?page=2')).map(row => row.id)).toEqual(['order-1', 'order-0'])
      expect(await h.orders('?page=0')).toHaveLength(50)
      expect((await h.orders('?status=pending&provider=mock&q=%20MIXED%20')).map(row => row.id)).toHaveLength(26)
      for (const q of ['order-0', 'payment-0', 'remote-0']) expect((await h.orders('?q=' + q)).map(row => row.id)).toEqual(['order-0'])
      expect(await h.orders('?q=%27%20OR%201%3D1--')).toEqual([])
      expect(await h.orders('?status=paid%27%20OR%201%3D1--')).toEqual([])
    } finally { await h.close() }
  })
  it('详情按原响应返回摘要、订单余额为数字，缺失404且无客户payload或邮件参数', async () => {
    const h = await setup(backend)
    try {
      const response = await h.request('/orders/order-0')
      expect(response.status).toBe(200)
      const body = await response.json() as AdminOrderDetail
      expect(Object.keys(body).sort()).toEqual(['order', 'events', 'ledger', 'audit', 'emails'].sort())
      expect(body).toMatchObject({ order: { id: 'order-0', user_id: 'member', user_email: 'Mixed@example.com', user_credits: 5 },
        events: [{ id: 'event', error: 'diagnostic' }], ledger: [{ delta: 5 }], audit: [{ id: 'audit', admin_email: null }], emails: [{ id: 'email' }] })
      expect(JSON.stringify(body)).not.toContain('PRIVATE_')
      for (const id of ['missing', encodeURIComponent("order-0' OR 1=1 --")]) {
        const missing = await h.request('/orders/' + id)
        expect(missing.status).toBe(404)
        expect(await missing.json()).toEqual({ error: 'not_found' })
      }
    } finally { await h.close() }
  })
  it('auth先于故障查询，匿名401/普通403不受伪造userId影响，未知原错到500', async () => {
    const h = await setup(backend)
    try {
      const before = await h.database.query('SELECT * FROM users ORDER BY id')
      const sessions = await h.database.query('SELECT * FROM sessions ORDER BY id')
      await h.database.execute('ALTER TABLE orders RENAME TO missing_orders')
      for (const path of ['/orders?userId=admin', '/orders/order-0?userId=admin']) {
        expect((await h.request(path, '')).status).toBe(401)
        expect((await h.request(path, 'member')).status).toBe(403)
        const response = await h.request(path)
        expect(response.status).toBe(500)
        expect(await response.json()).toEqual({ error: 'internal_error' })
        expect(h.caught()).toBe(h.original())
        expect((h.caught() as Error).stack).toBeTruthy()
      }
      expect(await h.database.query('SELECT * FROM users ORDER BY id')).toEqual(before)
      expect(await h.database.query('SELECT * FROM sessions ORDER BY id')).toEqual(sessions)
      expect(await h.database.query('SELECT id FROM admin_audit')).toEqual([{ id: 'audit' }])
    } finally { await h.close() }
  })
  it('只读factory不挂隐含写路径，宿主对跨Origin POST仍先拒绝', async () => {
    const h = await setup(backend)
    try {
      const response = await h.request('/orders/order-0/reconcile', 'admin', 'POST', 'https://evil.test')
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ error: 'bad_origin' })
      expect((await h.request('/orders/order-0/reconcile', 'admin', 'POST')).status).toBe(404)
      expect(await h.database.first("SELECT last_reconciled_at FROM orders WHERE id='order-0'")).toEqual({ last_reconciled_at: null })
    } finally { await h.close() }
  })
})
it('默认Workers只读路由逐请求装配D1，兼容详情并独立检查管理员', async () => {
  const h = await setup('d1', true)
  try {
    expect(await h.orders()).toHaveLength(50)
    expect((await h.request('/orders/order-0')).status).toBe(200)
    expect((await h.request('/orders', 'member')).status).toBe(403)
    await h.database.execute("UPDATE users SET email='changed@example.com' WHERE id='member'")
    expect(await (await h.request('/orders/order-0')).json()).toMatchObject({ order: { user_email: 'changed@example.com' } })
  } finally { await h.close() }
})
