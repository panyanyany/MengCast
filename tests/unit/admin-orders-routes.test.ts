import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { site } from '#/config/site'
import { app } from '#/server/app'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

const ORIGIN = 'http://localhost'
describe('后台订单查询与查单 HTTP', () => {
  let sqlite: DatabaseSync
  let env: Env
  let admin: string
  let member: string
  let orderId: string
  // 真实会话、父级权限和查单入账；mock 支付适配只替代外部支付商。
  const request = (path: string, cookie = admin, body?: unknown) => app.request(`${ORIGIN}/api${path}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, env)
  const login = async (email: string) => (await request('/auth/dev-login', '', { email })).headers.get('set-cookie')!.split(';')[0]!
  beforeEach(async () => {
    sqlite = new DatabaseSync(':memory:'); migrate(sqlite)
    // 前置真实下单显式配置限流边界，产品仍拒绝缺失能力。
    env = { AUTH_LIMITER: { limit: async () => ({ success: true }) }, DB: d1Shim(sqlite), KV: kvShim(), APP_ENV: 'development', SITE_URL: ORIGIN, PAYMENT_PROVIDER: 'mock',
      ADMIN_EMAILS: 'admin@example.com', SESSION_SECRET: 'test-session-secret-0123456789abcdef' } as unknown as Env
    // 未配置真实发信凭据，禁止任何意外外部 HTTP。
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('unexpected external HTTP') }))
    admin = await login('admin@example.com'); member = await login('member@example.com')
    orderId = ((await (await request('/checkout', member, { packageId: site.packages[0]!.id })).json()) as { orderId: string }).orderId
  })
  afterEach(() => { sqlite.close(); vi.unstubAllGlobals() })

  it('匿名与普通用户不能查询订单、详情或触发后台查单', async () => {
    for (const cookie of ['', member]) {
      for (const [path, body] of [['/admin/orders', undefined], [`/admin/orders/${orderId}`, undefined],
        [`/admin/orders/${orderId}/reconcile`, {}]] as const) {
        expect((await request(path, cookie, body)).status).toBe(cookie ? 403 : 401)
      }
    }
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM admin_audit').get()).toEqual({ n: 0 })
    expect(sqlite.prepare('SELECT last_reconciled_at FROM orders').get()).toEqual({ last_reconciled_at: null })
  })

  it('管理员可筛选订单和查看详情，缺失订单返回404', async () => {
    const result = await (await request('/admin/orders?status=pending&provider=mock&q=member')).json() as { orders: { id: string }[] }
    expect(result.orders.map((order) => order.id)).toEqual([orderId])
    expect(await (await request('/admin/orders?status=paid')).json()).toEqual({ orders: [] })
    expect(await (await request(`/admin/orders/${orderId}`)).json()).toMatchObject({
      order: { id: orderId, user_email: 'member@example.com', user_credits: 0 }, events: [], ledger: [], audit: [], emails: [],
    })
    expect((await request('/admin/orders/missing')).status).toBe(404)
    expect((await request('/admin/orders/missing/reconcile', admin, {})).status).toBe(404)
  })

  it('查单统一入账并保留详情审计，迟到事件不会重复积分和通知', async () => {
    expect(await (await request(`/admin/orders/${orderId}/reconcile`, admin, {})).json()).toEqual({ status: 'unpaid' })
    const payment = { orderId, outcome: 'paid', eventId: 'late-webhook' }
    expect((await request('/mock-payments/complete', member, { ...payment, deliver: false })).status).toBe(200)
    expect(await (await request(`/admin/orders/${orderId}/reconcile`, admin, {})).json()).toEqual({ status: 'processed' })
    expect(await (await request('/mock-payments/complete', member, payment)).json()).toMatchObject({ status: 'duplicate' })
    expect(await (await request(`/admin/orders/${orderId}/reconcile`, admin, {})).json()).toEqual({ status: 'skipped' })
    const credits = site.packages[0]!.credits
    expect(sqlite.prepare('SELECT credits FROM users WHERE email = ?').get('member@example.com')).toEqual({ credits })
    expect(sqlite.prepare('SELECT SUM(delta) AS n FROM credit_ledger').get()).toEqual({ n: credits })
    expect(sqlite.prepare('SELECT SUM(remaining) AS n FROM credit_grants').get()).toEqual({ n: credits })
    const detail = await (await request(`/admin/orders/${orderId}`)).json() as {
      order: { status: string }; events: { status: string; payload?: string }[]; ledger: unknown[]; audit: { action: string }[]; emails: unknown[]
    }
    expect(detail.order.status).toBe('paid')
    expect(detail.events).toHaveLength(2)
    expect(detail.events.every((event) => event.status === 'processed' && event.payload === undefined)).toBe(true)
    expect(detail.ledger).toHaveLength(1)
    expect(detail.audit.map((row) => row.action)).toEqual(['order.reconcile', 'order.reconcile', 'order.reconcile'])
    expect(detail.emails).toHaveLength(1)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('补单维持权限及资格先于备注校验，写入保留备注原文', async () => {
    const path = `/admin/orders/${orderId}/mark-paid`
    expect((await request(path, '', { note: '核对' })).status).toBe(401)
    expect((await request(path, member, { note: '核对' })).status).toBe(403)
    expect((await request('/admin/orders/missing/mark-paid', admin, {})).status).toBe(404)
    sqlite.prepare("UPDATE orders SET status='paid'").run()
    expect((await request(path, admin, {})).status).toBe(409)
    sqlite.prepare("UPDATE orders SET status='pending'").run()
    const rejected = await request(path, admin, { note: '  ' })
    expect(rejected.status).toBe(400)
    expect(await rejected.json()).toMatchObject({ error: 'note_required' })
    const note = '  已核对原始备注  '
    expect((await request(path, admin, { note })).status).toBe(200)
    expect(sqlite.prepare('SELECT note FROM credit_ledger').get()).toEqual({ note: `admin mark-paid: ${note}` })
    expect(sqlite.prepare('SELECT detail FROM admin_audit').get()).toEqual({ detail: JSON.stringify({ note }) })
  })

  it('补单审计真实 CHECK 失败时订单和账务全部回滚', async () => {
    sqlite.exec('CREATE TABLE unrelated_audit_guard(ok INTEGER CONSTRAINT unrelated_audit_check CHECK(ok=1))')
    sqlite.exec('CREATE TRIGGER audit_tail_failure BEFORE INSERT ON admin_audit BEGIN INSERT INTO unrelated_audit_guard(ok) VALUES(0); END')
    const response = await request(`/admin/orders/${orderId}/mark-paid`, admin, { note: '已核对' })
    expect(response.status).toBe(500)
    expect(sqlite.prepare('SELECT status FROM orders').get()).toEqual({ status: 'pending' })
    expect(sqlite.prepare('SELECT * FROM credit_ledger').all()).toEqual([])
    expect(sqlite.prepare('SELECT * FROM credit_grants').all()).toEqual([])
    expect(sqlite.prepare('SELECT * FROM admin_audit').all()).toEqual([])
    expect(sqlite.prepare('SELECT * FROM email_outbox').all()).toEqual([])
  })

  it('未知审计唯一约束返回500且不留下付款或积分', async () => {
    sqlite.exec('CREATE UNIQUE INDEX unrelated_audit_action ON admin_audit(action)')
    sqlite.exec("INSERT INTO admin_audit(id,admin_user_id,action,target_type,target_id,created_at) SELECT 'existing',id,'order.mark_paid','order','historical','2026-01-01' FROM users WHERE role='admin'")
    const response = await request(`/admin/orders/${orderId}/mark-paid`, admin, { note: '已核对' })
    expect(response.status).toBe(500)
    expect(sqlite.prepare('SELECT status FROM orders').get()).toEqual({ status: 'pending' })
    expect(sqlite.prepare('SELECT * FROM credit_ledger').all()).toEqual([])
    expect(sqlite.prepare('SELECT id FROM admin_audit').all()).toEqual([{ id: 'existing' }])
    expect(sqlite.prepare('SELECT * FROM email_outbox').all()).toEqual([])
  })

  it('普通用户不能退款或补单，管理员补单与迟到付款共用幂等键', async () => {
    for (const action of ['refund', 'mark-paid']) {
      expect((await request(`/admin/orders/${orderId}/${action}`, member, { note: '核对' })).status).toBe(403)
    }
    expect(await (await request(`/admin/orders/${orderId}/mark-paid`, admin, { note: '已核对到账' })).json()).toEqual({ ok: true })
    expect((await request('/mock-payments/complete', member, { orderId, outcome: 'paid', eventId: 'after-manual' })).status).toBe(200)
    const credits = site.packages[0]!.credits
    expect(sqlite.prepare('SELECT credits FROM users WHERE email = ?').get('member@example.com')).toEqual({ credits })
    expect(sqlite.prepare('SELECT SUM(delta) AS n FROM credit_ledger').get()).toEqual({ n: credits })
    expect(sqlite.prepare('SELECT SUM(remaining) AS n FROM credit_grants').get()).toEqual({ n: credits })
    expect(sqlite.prepare('SELECT idempotency_key FROM credit_ledger').all()).toEqual([{ idempotency_key: `order:${orderId}` }])
    expect(sqlite.prepare('SELECT action FROM admin_audit').all()).toEqual([{ action: 'order.mark_paid' }])
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM email_outbox').get()).toEqual({ n: 1 })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('部分退款按比例回收三方账务，固定退款单号重复请求不重复扣减', async () => {
    await request(`/admin/orders/${orderId}/mark-paid`, admin, { note: '已核对' })
    const amountCents = Math.floor(site.packages[0]!.priceCents / 2)
    const body = { note: '部分退回', amountCents, mode: 'local', refundId: 'refund-fixed' }
    expect(await (await request(`/admin/orders/${orderId}/refund`, admin, body)).json()).toEqual({ ok: true, requested: false, refunded: true })
    expect(await (await request(`/admin/orders/${orderId}/refund`, admin, body)).json()).toEqual({ ok: true, requested: false, refunded: false })
    const order = sqlite.prepare('SELECT credits, refunded_credits, refunded_amount_cents, status FROM orders').get()!
    const remaining = Number(order.credits) - Number(order.refunded_credits)
    expect(order).toMatchObject({ refunded_amount_cents: amountCents, status: 'paid' })
    expect(Number(order.refunded_credits)).toBeGreaterThan(0)
    expect(sqlite.prepare('SELECT credits FROM users WHERE email = ?').get('member@example.com')).toEqual({ credits: remaining })
    expect(sqlite.prepare('SELECT SUM(delta) AS n FROM credit_ledger').get()).toEqual({ n: remaining })
    expect(sqlite.prepare('SELECT SUM(remaining) AS n FROM credit_grants').get()).toEqual({ n: remaining })
    expect(sqlite.prepare('SELECT action FROM admin_audit').all()).toEqual([
      { action: 'order.mark_paid' }, { action: 'order.refund' }, { action: 'order.refund' },
    ])
    expect(fetch).not.toHaveBeenCalled()
  })

  it('订阅订单必须查单，拒绝手动补单且不改账务', async () => {
    sqlite.prepare('UPDATE orders SET package_id = ? WHERE id = ?').run(site.plans[0]!.id, orderId)
    expect((await request(`/admin/orders/${orderId}/mark-paid`, admin, { note: '已核对' })).status).toBe(409)
    expect(sqlite.prepare('SELECT status FROM orders').get()).toEqual({ status: 'pending' })
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM credit_ledger').get()).toEqual({ n: 0 })
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM admin_audit').get()).toEqual({ n: 0 })
  })

})
