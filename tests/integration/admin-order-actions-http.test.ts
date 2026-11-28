import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { describe, expect, it, vi } from 'vitest'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import { createAdminOrderActionRoutes } from '../../src/server/admin-routes/orders'

import { createD1AdminOrderQueryStore, createPostgresAdminOrderQueryStore } from '../../src/server/platform/database/admin-order-query-store'
import { createD1AdminAuditStore, createPostgresAdminAuditStore } from '../../src/server/platform/database/admin-audit-store'
import { createD1AdminMarkPaidStore } from '../../src/server/platform/database/d1-admin-credit-store'
import { createPostgresAdminMarkPaidStore } from '../../src/server/platform/database/postgres-admin-credit-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import { createD1ReconcileStore, createPostgresReconcileStore } from '../../src/server/platform/database/reconcile-store'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { processPaymentEvent } from '../../src/server/orders'
import type { PaidEvent, PaymentProvider } from '../../src/server/payments/types'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const origin = 'http://localhost'
const seed = { userId: 'buyer', orderId: 'order', generationId: 'generation' }
const paid: PaidEvent = { kind: 'paid', eventId: 'paid', eventType: 'paid', orderId: 'order', providerOrderId: null, providerPaymentId: 'payment', paidAmount: '1', paidCurrency: 'USD', paidAmountCents: 100 }
/** 原生业务/会话不替换，只有支付商网络和通知出口为可控外部边界。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  await h.seed(seed)
  await h.database.execute("INSERT INTO users(id,email,role,created_at) VALUES ('admin','admin@example.com','admin','2026')")
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  for (const userId of ['admin', 'buyer']) await sessions.create({ id: await sha256Hex(userId), userId, expiresAt: '2099', createdAt: '2026', userAgent: null, ip: null })
  const orders = h.d1 ? createD1AdminOrderQueryStore(h.d1) : createPostgresAdminOrderQueryStore(h.pool!)
  const audit = h.d1 ? createD1AdminAuditStore(h.d1) : createPostgresAdminAuditStore(h.pool!)
  const mark = h.d1 ? createD1AdminMarkPaidStore(h.d1) : createPostgresAdminMarkPaidStore(h.pool!)
  let original: unknown, caught: unknown, providerError: Error | undefined, notifyError: Error | undefined, cue = false
  const append = audit.append, markPaid = mark.markPaid
  audit.append = async c => { try { return await append(c) } catch (error) { original = error; throw error } }
  mark.markPaid = async c => { try { return await markPaid(c) } catch (error) { original = error; throw error } }
  const notify = vi.fn(async () => {
    // 通知出口必须已经能从独立读取看到整笔账务提交。
    expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10, order: 'paid' })
    if (notifyError) throw notifyError
  })
  const lookup = vi.fn(async () => { if (providerError) throw providerError; return cue ? { event: paid, raw: { provider: 'raw' } } : null })
  const provider: PaymentProvider = { id: 'mock', createCheckout: async () => ({ url: 'unused', sessionId: null }), fetchPaidEvent: lookup }
  const payment = { store: createPaymentStore(h.d1 ? { backend: 'd1', database: h.d1 } : { backend: 'postgres', pool: h.pool! }), siteDomain: 'local', expectedProductId: () => null, referralCredits: async () => 0, notifyPaid: notify }
  const host = new Hono<AppContext>()
  host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
    (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  host.use('*', async (c, next) => {
    c.set('authentication', { sessions, signup, adminEmails: [], readLoginSettings: async () => ({ signupBonusCredits: 0, signupBonusValidDays: 0, referralRewardCredits: 0 }) })
    if (c.req.header('origin') !== origin) throw new ApiError(403, 'bad_origin')
    c.set('user', await loadSessionUser(c)); await next()
  })
  host.route('/admin', createAdminOrderActionRoutes<AppContext>({ orders, audit, markPaid: { store: mark, notifyPaid: notify }, reconcile: {
    store: h.d1 ? createD1ReconcileStore(h.d1) : createPostgresReconcileStore(h.pool!), providerFor: () => provider, payment,
  } }))
  const request = (action: string, body: unknown = {}, id = 'order', user = 'admin', requestOrigin = origin) => host.request(`${origin}/admin/orders/${id}/${action}`, {
    method: 'POST', headers: { origin: requestOrigin, cookie: user ? `sid=${user}` : '', 'content-type': 'application/json' }, body: JSON.stringify(body),
  }, { APP_ENV: 'development' } as Env)
  return { ...h, request, notify, lookup, payment, original: () => original, caught: () => caught,
    cue: () => { cue = true }, providerError: (error: Error) => { providerError = error }, notifyError: (error: Error) => { notifyError = error } }
}
/** 真实约束只拦指定审计动作，用于区分事务内失败与后提交失败。 */
async function auditFault(h: Awaited<ReturnType<typeof setup>>, action: string, kind = 'check') {
  if (kind === 'unique') {
    await h.database.execute('CREATE UNIQUE INDEX action_unique ON admin_audit(action,target_id)')
    await h.database.execute(`INSERT INTO admin_audit VALUES ('existing','admin','${action}','order','order',NULL,'2026')`)
  } else if (h.d1) {
    await h.database.execute('CREATE TABLE audit_guard(ok INTEGER CONSTRAINT action_check CHECK(ok=1))')
    await h.database.execute(`CREATE TRIGGER audit_tail BEFORE INSERT ON admin_audit WHEN NEW.action='${action}' BEGIN INSERT INTO audit_guard VALUES(0); END`)
  } else await h.database.execute(`ALTER TABLE admin_audit ADD CONSTRAINT action_check CHECK(action<>'${action}')`)
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}补单查单原生HTTP`, () => {
  it('真实auth/CSRF零写，补单资格先于note并保留订阅/终态拒绝', async () => {
    const h = await setup(backend)
    try {
      for (const action of ['mark-paid', 'reconcile']) {
        expect((await h.request(action, {}, 'order', '')).status).toBe(401)
        expect((await h.request(action, {}, 'order', 'buyer')).status).toBe(403)
        expect((await h.request(action, {}, 'order', 'admin', 'https://evil.test')).status).toBe(403)
        expect((await h.request(action, {}, 'missing')).status).toBe(404)
      }
      expect(await (await h.request('mark-paid')).json()).toEqual({ error: 'note_required' })
      for (const status of ['paid', 'refunded']) {
        await h.database.execute(`UPDATE orders SET status='${status}'`)
        expect(await (await h.request('mark-paid')).json()).toEqual({ error: 'order_already_paid' })
      }
      await h.database.execute("UPDATE orders SET status='pending',subscription_id='sub'")
      expect(await (await h.request('mark-paid')).json()).toEqual({ error: 'subscription_order_use_reconcile' })
      expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
      expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
      expect(h.notify).not.toHaveBeenCalled(); expect(h.lookup).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
  it('补单提交后才通知，不重复补单审计；迟到webhook同order购买键', async () => {
    const h = await setup(backend)
    try {
      expect(await (await h.request('mark-paid', { note: ' verified ', adminId: 'buyer' })).json()).toEqual({ ok: true })
      expect(h.notify).toHaveBeenCalledOnce()
      expect(await processPaymentEvent(h.payment, 'mock', paid, '{}')).toMatchObject({ status: 'duplicate' })
      expect(await h.database.query('SELECT idempotency_key FROM credit_ledger')).toEqual([{ idempotency_key: 'order:order' }])
      expect(await h.database.query('SELECT admin_user_id,action,detail FROM admin_audit')).toEqual([{ admin_user_id: 'admin', action: 'order.mark_paid', detail: '{"note":" verified "}' }])
    } finally { await h.close() }
  })
  it('真实HTTP补单与webhook竞争仍只有一笔购买', async () => {
    const h = await setup(backend)
    try {
      const [response] = await Promise.all([h.request('mark-paid', { note: 'verified' }), processPaymentEvent(h.payment, 'mock', paid, '{}')])
      expect([200, 409]).toContain(response.status)
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10, order: 'paid' })
      expect(await h.database.query('SELECT idempotency_key FROM credit_ledger')).toEqual([{ idempotency_key: 'order:order' }])
      expect((await h.database.query('SELECT id FROM admin_audit')).length).toBeLessThanOrEqual(1)
    } finally { await h.close() }
  })
  for (const kind of ['check', 'unique']) it(`补单尾审计真实${kind}回滚，原错500且不通知`, async () => {
    const h = await setup(backend)
    try {
      await auditFault(h, 'order.mark_paid', kind)
      expect((await h.request('mark-paid', { note: 'verified' })).status).toBe(500)
      expect(h.caught()).toBe(h.original()); expect((h.caught() as Error).stack).toBeTruthy()
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0, order: 'pending' })
      expect(await h.database.query('SELECT id FROM admin_audit')).toEqual(kind === 'unique' ? [{ id: 'existing' }] : [])
      expect(h.notify).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
  it('查单默认零间隔、review与终态不外呼，真实event/raw经支付入口入账并单独审计', async () => {
    const h = await setup(backend), clock = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 1))
    try {
      for (let i = 0; i < 2; i++) expect(await (await h.request('reconcile')).json()).toEqual({ status: 'unpaid' })
      expect(h.lookup).toHaveBeenCalledTimes(2)
      await h.database.execute("INSERT INTO payment_events VALUES ('review','mock','review','paid','order','mismatch',NULL,'{}','2026')")
      expect(await (await h.request('reconcile')).json()).toEqual({ status: 'review' })
      expect(h.lookup).toHaveBeenCalledTimes(2)
      await h.database.execute("DELETE FROM payment_events WHERE id='review'"); h.cue()
      expect(await (await h.request('reconcile')).json()).toEqual({ status: 'processed' })
      expect(await (await h.request('reconcile')).json()).toEqual({ status: 'skipped' })
      expect(h.lookup).toHaveBeenCalledTimes(3)
      expect(await h.database.query('SELECT payload FROM payment_events')).toEqual([{ payload: '{"provider":"raw"}' }])
      expect(await h.database.query('SELECT action FROM admin_audit')).toHaveLength(5)
      expect(h.notify).toHaveBeenCalledOnce()
    } finally { clock.mockRestore(); await h.close() }
  })
  it('provider原错保留；通知与查单动作审计失败时已提交paid不回滚', async () => {
    const h = await setup(backend)
    try {
      const failure = new Error('provider unavailable'); h.providerError(failure)
      expect((await h.request('reconcile')).status).toBe(500); expect(h.caught()).toBe(failure)
      expect(await h.read(seed)).toMatchObject({ balance: 0, order: 'pending' })
      const notifyFailure = new Error('notification unavailable'); h.notifyError(notifyFailure)
      expect((await h.request('mark-paid', { note: 'verified' })).status).toBe(500); expect(h.caught()).toBe(notifyFailure)
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10, order: 'paid' })
      expect(await h.database.query('SELECT action FROM admin_audit')).toEqual([{ action: 'order.mark_paid' }])
    } finally { await h.close() }
    const after = await setup(backend)
    try {
      after.cue(); await auditFault(after, 'order.reconcile')
      expect((await after.request('reconcile')).status).toBe(500)
      expect(after.caught()).toBe(after.original()); expect((after.caught() as Error).stack).toBeTruthy()
      expect(await after.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10, order: 'paid' })
      expect(after.notify).toHaveBeenCalledOnce()
      expect(await after.database.query('SELECT * FROM admin_audit')).toEqual([])
    } finally { await after.close() }
  })
})
