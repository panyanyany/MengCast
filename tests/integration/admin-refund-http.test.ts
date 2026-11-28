import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { describe, expect, it } from 'vitest'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import { createAdminOrderRefundRoutes } from '../../src/server/admin-routes/orders'
import { adminOrderRoutes } from '../../src/server/platform/workers-admin-orders-routes'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import { createD1RefundStore } from '../../src/server/platform/database/d1-refund-store'
import { createPostgresRefundStore } from '../../src/server/platform/database/postgres-refund-store'
import { createD1AdminOrderQueryStore, createPostgresAdminOrderQueryStore } from '../../src/server/platform/database/admin-order-query-store'
import { createD1AdminAuditStore, createPostgresAdminAuditStore } from '../../src/server/platform/database/admin-audit-store'
import type { PaymentProvider, RefundRequest } from '../../src/server/payments/types'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { processPaymentEvent } from '../../src/server/orders'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const seed = { userId: 'buyer', orderId: 'order', generationId: 'generation' }, origin = 'http://localhost'
/** 原生会话和真实付款建立可退订单，默认D1旧入口先复现事务缺陷。 */
async function setup(backend: BusinessBackend = 'd1', native = false) {
  const h = await createBusinessHarness(backend)
  await h.seed(seed)
  await h.database.execute("INSERT INTO users(id,email,role,created_at) VALUES ('admin','admin@example.com','admin','2026')")
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  for (const userId of ['admin', 'buyer']) await sessions.create({ id: await sha256Hex(userId), userId, expiresAt: '2099', createdAt: '2026', userAgent: null, ip: null })
  const refunds = h.d1 ? createD1RefundStore(h.d1) : createPostgresRefundStore(h.pool!)
  const payment = { store: createPaymentStore(h.d1 ? { backend: 'd1', database: h.d1 } : { backend: 'postgres', pool: h.pool! }), refunds,
    siteDomain: 'local', expectedProductId: () => null, referralCredits: async () => 0, notifyPaid: async () => {} }
  await processPaymentEvent(payment, 'mock', { kind: 'paid', eventId: 'paid', eventType: 'paid', orderId: 'order', providerOrderId: null, providerPaymentId: 'payment', paidAmount: '1', paidCurrency: 'USD', paidAmountCents: 100 }, '{}')
  let caught: unknown, original: unknown, providerError: unknown
  const calls: Array<RefundRequest & { receiver: string }> = []
  const provider: PaymentProvider = { id: 'dodo', createCheckout: async () => { throw new Error('unused') },
    async refund(input) { calls.push({ ...input, receiver: this.id }); if (providerError) throw providerError; return { refundId: 'refund_1', status: 'pending' } } }
  const audit = h.d1 ? createD1AdminAuditStore(h.d1) : createPostgresAdminAuditStore(h.pool!)
  // 只观测真实原生异常，宿主仍接收到同一个对象及堆栈。
  const append = audit.append.bind(audit), refund = refunds.refund.bind(refunds)
  audit.append = async c => { try { await append(c) } catch (error) { original = error; throw error } }
  refunds.refund = async c => { try { return await refund(c) } catch (error) { original = error; throw error } }
  const host = new Hono<AppContext>()
  host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
    (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  host.use('*', async (c, next) => {
    c.set('authentication', { sessions, signup, adminEmails: [], readLoginSettings: async () => ({ signupBonusCredits: 0, signupBonusValidDays: 0, referralRewardCredits: 0 }) })
    if (c.req.header('origin') !== origin) throw new ApiError(403, 'bad_origin')
    c.set('user', await loadSessionUser(c)); await next()
  })
  host.route('/admin', native ? createAdminOrderRefundRoutes<AppContext>({ orders: h.d1 ? createD1AdminOrderQueryStore(h.d1) : createPostgresAdminOrderQueryStore(h.pool!), refunds, audit, providerFor: id => id === 'mock' ? null : provider }) : adminOrderRoutes)
  const request = (body: unknown = {}, id = 'order', user = 'admin', requestOrigin = origin) => host.request(`${origin}/admin/orders/${id}/refund`, {
    method: 'POST', headers: { origin: requestOrigin, cookie: user ? `sid=${user}` : '', 'content-type': 'application/json' }, body: JSON.stringify(body),
  }, (native ? { APP_ENV: 'development' } : { APP_ENV: 'development', DB: h.d1 }) as Env)
  return { ...h, payment, request, caught: () => caught, original: () => original, calls, failProvider: (error: unknown) => { providerError = error } }
}
/** 对比整笔账务和会话，不能只比较审计写入结果。 */
async function snapshot(h: Awaited<ReturnType<typeof setup>>) {
  return Promise.all(['users', 'sessions', 'orders', 'credit_ledger', 'credit_grants', 'credit_allocations', 'payment_events', 'admin_audit'].map(table => h.database.query(`SELECT * FROM ${table} ORDER BY 1`)))
}
/** 实际CHECK约束拒绝尾审计，不能用RAISE文本假装约束。 */
async function fault(h: Awaited<ReturnType<typeof setup>>, kind = 'check') {
  if (kind === 'unique') {
    await h.database.execute('CREATE UNIQUE INDEX refund_http_unique ON admin_audit(action,target_id)')
    await h.database.execute("INSERT INTO admin_audit VALUES ('old','admin','order.refund','order','order',NULL,'2026')")
  } else if (h.d1) {
    await h.database.execute('CREATE TABLE audit_guard(ok INTEGER CONSTRAINT refund_http_check CHECK(ok=1))')
    await h.database.execute('CREATE TRIGGER audit_tail BEFORE INSERT ON admin_audit BEGIN INSERT INTO audit_guard VALUES(0); END')
  } else await h.database.execute("ALTER TABLE admin_audit ADD CONSTRAINT refund_http_check CHECK(action NOT IN ('order.refund','order.refund_requested'))")
}
it('旧默认D1 HTTP尾audit CHECK失败时本地部分退款必须整笔回滚', async () => {
  const h = await setup()
  try {
    await fault(h)
    const before = await snapshot(h)
    expect((await h.request({ mode: 'local', note: 'support', amountCents: 40 })).status).toBe(500)
    expect(await snapshot(h)).toEqual(before)
  } finally { await h.close() }
})

for (const backend of ['d1', 'postgres'] as const) describe(`${backend}原生退款HTTP`, () => {
  it('会话、CSRF、订单资格及请求校验拒绝时零写入', async () => {
    const h = await setup(backend, true)
    try {
      const before = await snapshot(h)
      const cases: Array<[unknown, string, string, string, number, string]> = [
        [{}, 'order', '', origin, 401, 'unauthorized'], [{}, 'order', 'buyer', origin, 403, 'forbidden'],
        [{}, 'order', 'admin', 'https://wrong', 403, 'bad_origin'], [{}, 'missing', 'admin', origin, 404, 'not_found'],
        [{}, 'order', 'admin', origin, 400, 'note_required'],
        ...[0, -1, 1.5, 101, 'bad'].map(amountCents => [{ note: 'support', amountCents }, 'order', 'admin', origin, 400, 'invalid_amount'] as [unknown, string, string, string, number, string]),
      ]
      for (const [body, id, user, requestOrigin, status, error] of cases) {
        const response = await h.request(body, id, user, requestOrigin)
        expect(response.status).toBe(status); expect(await response.json()).toEqual({ error })
      }
      expect(await snapshot(h)).toEqual(before)
      await h.database.execute("UPDATE orders SET status='pending' WHERE id='order'")
      expect(await (await h.request()).json()).toEqual({ error: 'order_not_paid' })
      expect(h.calls).toHaveLength(0)
    } finally { await h.close() }
  })
  it('部分、重复及全额退款保持三账一致，每次后台动作审计且webhook不重复回收', async () => {
    const h = await setup(backend, true)
    try {
      const first = await h.request({ note: 'support', amountCents: 40 })
      expect(await first.json()).toEqual({ ok: true, requested: false, refunded: true })
      expect(await (await h.request({ note: 'duplicate', amountCents: 40, refundId: 'admin:0:40' })).json()).toEqual({ ok: true, requested: false, refunded: false })
      await processPaymentEvent(h.payment, 'mock', { kind: 'refunded', eventId: 'late', eventType: 'refunded', orderId: 'order', refundId: 'admin:0:40', refundAmountCents: 40, providerPaymentId: 'payment', originalAmountCents: 100 }, '{}')
      expect(await h.read(seed)).toMatchObject({ balance: 6, ledger: 6, grants: 6 })
      expect(await (await h.request({ note: 'rest' })).json()).toEqual({ ok: true, requested: false, refunded: true })
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0, order: 'refunded' })
      const rows = await h.database.query<{ detail: string }>('SELECT detail FROM admin_audit ORDER BY created_at,id')
      expect(rows).toHaveLength(3)
      expect(rows.map(row => JSON.parse(row.detail).status).sort()).toEqual(['duplicate', 'processed', 'processed'])
      expect(h.calls).toHaveLength(0)
    } finally { await h.close() }
  })
  for (const kind of ['check', 'unique']) it(`${kind}尾审计原错穿透且整笔退款回滚`, async () => {
    const h = await setup(backend, true)
    try {
      await fault(h, kind)
      const before = await snapshot(h)
      expect((await h.request({ note: 'support', mode: 'local', amountCents: 40 })).status).toBe(500)
      expect(h.caught()).toBe(h.original()); expect(h.original()).toBeInstanceOf(Error)
      expect((h.original() as Error).stack).toBeTruthy()
      expect(await snapshot(h)).toEqual(before)
    } finally { await h.close() }
  })
  it('真实商户本地退款号校验复用原前缀，显式号保持幂等', async () => {
    const h = await setup(backend, true)
    try {
      for (const provider of ['waffo', 'stripe', 'dodo']) {
        await h.database.execute(`UPDATE orders SET provider='${provider}' WHERE id='order'`)
        expect(await (await h.request({ mode: 'local', note: 'support', amountCents: 20 })).json()).toEqual({ error: 'refund_id_required' })
        if (provider !== 'dodo') expect(await (await h.request({ mode: 'local', note: 'support', amountCents: 20, refundId: 'wrong' })).json()).toEqual({ error: 'invalid_refund_id' })
      }
      expect(await (await h.request({ mode: 'local', note: 'support', amountCents: 20, refundId: 'real' })).json()).toMatchObject({ refunded: true })
      expect(await (await h.request({ mode: 'local', note: 'support', amountCents: 20, refundId: 'real' })).json()).toMatchObject({ refunded: false })
      expect(await h.read(seed)).toMatchObject({ balance: 8, ledger: 8, grants: 8 })
    } finally { await h.close() }
  })
  it('商户调用保留this、付款号和原币种，仅记请求审计不扣本地积分', async () => {
    const h = await setup(backend, true)
    try {
      await h.database.execute("UPDATE orders SET provider='dodo',paid_currency='EUR',paid_amount_cents=120 WHERE id='order'")
      expect(await (await h.request({ note: 'support', amountCents: 40 })).json()).toEqual({ ok: true, requested: true, refunded: false, refundId: 'refund_1', status: 'pending' })
      expect(h.calls[0]).toMatchObject({ receiver: 'dodo', orderId: 'order', providerPaymentId: 'payment', currency: 'EUR', amountCents: 40, fullAmount: false, reason: 'support' })
      await h.request({ note: 'all' })
      expect(h.calls[1]).toMatchObject({ amountCents: 120, fullAmount: true })
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10, order: 'paid' })
      expect(await h.database.query('SELECT action FROM admin_audit')).toEqual([{ action: 'order.refund_requested' }, { action: 'order.refund_requested' }])
    } finally { await h.close() }
  })
  it('付款号和退款窗口拒绝发生在外部动作之前', async () => {
    const h = await setup(backend, true)
    try {
      await h.database.execute("UPDATE orders SET provider='dodo',provider_payment_id=NULL WHERE id='order'")
      expect(await (await h.request({ note: 'support' })).json()).toEqual({ error: 'missing_provider_payment' })
      await h.database.execute("UPDATE orders SET provider_payment_id='payment',paid_at='2020-01-01' WHERE id='order'")
      expect(await (await h.request({ note: 'support' })).json()).toEqual({ error: 'refund_window_expired' })
      await h.database.execute("UPDATE orders SET provider='waffo',refunded_amount_cents=20 WHERE id='order'")
      expect(await (await h.request({ note: 'support' })).json()).toEqual({ error: 'waffo_refund_exists' })
      expect(h.calls).toHaveLength(0); expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
    } finally { await h.close() }
  })
  for (const failsAudit of [false, true]) it(`外部${failsAudit ? '成功后审计失败' : '失败'}不自动重试或改写本地账务`, async () => {
    const h = await setup(backend, true)
    try {
      await h.database.execute("UPDATE orders SET provider='dodo' WHERE id='order'")
      const externalError = new Error('provider unavailable')
      if (failsAudit) await fault(h); else h.failProvider(externalError)
      const before = await snapshot(h)
      expect((await h.request({ note: 'support', amountCents: 40 })).status).toBe(500)
      expect(h.calls).toHaveLength(1)
      expect(h.caught()).toBe(failsAudit ? h.original() : externalError)
      expect((h.caught() as Error).stack).toBeTruthy()
      expect(await snapshot(h)).toEqual(before)
    } finally { await h.close() }
  })
})
