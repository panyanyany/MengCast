import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { describe, expect, it, vi } from 'vitest'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import { createOrderRoutes } from '../../src/server/routes/orders'
import { createD1BillingQueryStore, createPostgresBillingQueryStore } from '../../src/server/platform/database/billing-query-store'
import { createD1ReconcileStore, createPostgresReconcileStore } from '../../src/server/platform/database/reconcile-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { reconcileOrder, type ReconcileDependencies } from '../../src/server/reconcile'
import type { PaidEvent, PaymentProvider } from '../../src/server/payments/types'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const ORIGIN = 'http://localhost'
const paid: PaidEvent = { kind: 'paid', eventId: 'lookup', eventType: 'paid', orderId: 'owner-order',
  providerOrderId: 'remote', providerPaymentId: 'payment', paidAmount: '1', paidCurrency: 'USD',
  paidAmountCents: 100, packageId: 'starter' }
/** 认证、认领和付款均用原生数据库；支付商与限流仅隔离外部网络。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  for (const id of ['owner', 'other']) {
    await h.seed({ userId: id, orderId: `${id}-order`, generationId: `${id}-generation` })
    await sessions.create({ id: await sha256Hex(id), userId: id, expiresAt: '2099-01-01', createdAt: '2026-01-01', userAgent: null, ip: null })
  }
  const fetchPaidEvent = vi.fn<NonNullable<PaymentProvider['fetchPaidEvent']>>(async () => null)
  const provider: PaymentProvider = { id: 'mock', fetchPaidEvent, createCheckout: async () => { throw new Error('Unused checkout') } }
  const deps: ReconcileDependencies = {
    store: h.d1 ? createD1ReconcileStore(h.d1) : createPostgresReconcileStore(h.pool!), providerFor: () => provider,
    payment: { store: createPaymentStore(h.d1 ? { backend: 'd1', database: h.d1 } : { backend: 'postgres', pool: h.pool! }),
      siteDomain: 'local.example', expectedProductId: () => null, referralCredits: async () => 0, notifyPaid: async () => {} },
  }
  const billing = h.d1 ? createD1BillingQueryStore(h.d1) : createPostgresBillingQueryStore(h.pool!)
  let denied = false
  let caught: unknown
  let original: unknown
  const limits: string[] = []
  const host = new Hono<AppContext>()
  host.onError((error, c) => {
    caught = error
    return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
      (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode)
  })
  host.use('*', async (c, next) => {
    c.set('authentication', { sessions, signup, adminEmails: [], readLoginSettings: async () => ({ signupBonusCredits: 0, signupBonusValidDays: 30, referralRewardCredits: 0 }) })
    if (!['GET', 'HEAD'].includes(c.req.method) && c.req.header('origin') !== ORIGIN) throw new ApiError(403, 'bad_origin')
    c.set('user', await loadSessionUser(c))
    await next()
  })
  host.route('/', createOrderRoutes({ billing,
    async reconcile(order, options) {
      try { return await reconcileOrder(deps, order, options) } catch (error) { original = error; throw error }
    },
    async limit(key) { limits.push(key); if (denied) throw new ApiError(429, 'rate_limited') },
  }))
  const request = (path: string, user = 'owner', post = false, origin = ORIGIN) => host.request(ORIGIN + path, {
    method: post ? 'POST' : 'GET', headers: { origin, cookie: user ? `sid=${user}` : '', 'content-type': 'application/json' },
    body: post ? JSON.stringify({ status: 'paid', amountCents: 0, credits: 99999, userId: 'other' }) : undefined,
  }, { APP_ENV: 'development', SITE_URL: ORIGIN } as Env)
  return { ...h, request, fetchPaidEvent, limits, billing, caught: () => caught, original: () => original, deny: () => { denied = true } }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} 订单HTTP`, () => {
  it('本人列表分页及公开白名单，匿名/CSRF/他人订单拒绝且不调用支付商', async () => {
    const h = await setup(backend)
    try {
      for (let i = 0; i < 50; i++) await h.database.execute(`INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,created_at,updated_at)
        VALUES ('page-${i}','owner','mock','starter',10,100,'USD','2035-01-01','2035-01-01')`)
      const first = await (await h.request('/api/orders?userId=other')).json() as { orders: Record<string, unknown>[] }
      expect(first.orders).toHaveLength(50)
      const second = await (await h.request('/api/orders?page=2')).json()
      expect(second).toMatchObject({ orders: [{ id: 'owner-order' }] })
      expect(Object.keys(first.orders[0]!).sort()).toEqual(['id', 'provider', 'packageId', 'credits', 'amountCents', 'currency',
        'paidAmountCents', 'paidCurrency', 'status', 'refundedAmountCents', 'refundedCredits', 'createdAt', 'paidAt', 'refundedAt', 'subscriptionId'].sort())
      expect(await (await h.request('/api/orders/owner-order')).json()).toMatchObject({ credits: 0, order: { id: 'owner-order' } })
      expect((await h.request('/api/orders', '')).status).toBe(401)
      expect((await h.request('/api/orders/owner-order/reconcile', 'owner', true, 'http://evil.test')).status).toBe(403)
      expect((await h.request('/api/orders/other-order')).status).toBe(404)
      expect((await h.request('/api/orders/other-order/reconcile', 'owner', true)).status).toBe(404)
      expect(h.fetchPaidEvent).not.toHaveBeenCalled()
    } finally { await h.close() }
  })

  it('实际付款查单返回最新订单余额，忽略body金额状态并保持重放一次入账', async () => {
    const h = await setup(backend)
    try {
      h.fetchPaidEvent.mockResolvedValue({ event: paid, raw: { provider: 'paid' } })
      const response = await h.request('/api/orders/owner-order/reconcile', 'owner', true)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ reconcile: 'processed', credits: 10, order: { status: 'paid', credits: 10, amountCents: 100 } })
      expect(await (await h.request('/api/orders/owner-order/reconcile', 'owner', true)).json()).toMatchObject({ reconcile: 'skipped', credits: 10 })
      expect(h.fetchPaidEvent).toHaveBeenCalledTimes(1)
      expect(await h.database.query('SELECT delta,idempotency_key FROM credit_ledger')).toEqual([{ delta: 10, idempotency_key: 'order:owner-order' }])
      expect(await h.billing.balance('other')).toBe(0)
      expect(await h.database.query('SELECT payload FROM payment_events')).toEqual([{ payload: JSON.stringify({ provider: 'paid' }) }])
    } finally { await h.close() }
  })

  it('10秒并发仅查一次；人工review和限流拒绝不认领或调用支付商', async () => {
    const h = await setup(backend)
    try {
      const results = await Promise.all([h.request('/api/orders/owner-order/reconcile', 'owner', true), h.request('/api/orders/owner-order/reconcile', 'owner', true)])
      const statuses = await Promise.all(results.map(async response => (await response.json() as { reconcile: string }).reconcile))
      expect(statuses.sort()).toEqual(['throttled', 'unpaid'])
      expect(h.fetchPaidEvent).toHaveBeenCalledTimes(1)
      expect(h.limits).toEqual(['reconcile:owner', 'reconcile:owner'])
      await h.database.execute(`INSERT INTO payment_events(id,provider,event_id,event_type,order_id,status,payload,created_at)
        VALUES ('review','mock','review','paid','other-order','mismatch','{}','2026-01-01')`)
      expect(await (await h.request('/api/orders/other-order/reconcile', 'other', true)).json()).toMatchObject({ reconcile: 'review' })
      h.deny()
      expect((await h.request('/api/orders/other-order/reconcile', 'other', true)).status).toBe(429)
      expect(await h.database.query("SELECT last_reconciled_at FROM orders WHERE id='other-order'")).toEqual([{ last_reconciled_at: null }])
      expect(h.fetchPaidEvent).toHaveBeenCalledTimes(1)
    } finally { await h.close() }
  })

  it('查单后消失或转移归属返回404，不返回他人的订单', async () => {
    const h = await setup(backend)
    try {
      h.fetchPaidEvent.mockImplementation(async () => {
        await h.database.execute("UPDATE orders SET user_id='other' WHERE id='owner-order'")
        return null
      })
      expect((await h.request('/api/orders/owner-order/reconcile', 'owner', true)).status).toBe(404)
      h.fetchPaidEvent.mockImplementation(async () => {
        await h.database.execute("DELETE FROM orders WHERE id='other-order'")
        return null
      })
      expect((await h.request('/api/orders/other-order/reconcile', 'other', true)).status).toBe(404)
    } finally { await h.close() }
  })

  it('未知支付商和真实数据库错误为500且保留原对象，不伪装unpaid', async () => {
    const h = await setup(backend)
    try {
      const failure = new Error('Provider transport failed')
      h.fetchPaidEvent.mockRejectedValue(failure)
      expect((await h.request('/api/orders/owner-order/reconcile', 'owner', true)).status).toBe(500)
      expect(h.caught()).toBe(failure)
      await h.database.execute('ALTER TABLE payment_events RENAME TO unavailable_events')
      expect((await h.request('/api/orders/other-order/reconcile', 'other', true)).status).toBe(500)
      expect(h.original()).toBeInstanceOf(Error)
      expect(h.caught()).toBe(h.original())
      expect((h.caught() as Error).stack).toBe((h.original() as Error).stack)
    } finally { await h.close() }
  })
})
