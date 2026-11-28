import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { site } from '#/config/site'
import { app } from '#/server/app'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

const ORIGIN = 'http://localhost'
describe('订阅与订单 HTTP 入口', () => {
  let sqlite: DatabaseSync
  let env: Env
  let cookie: string
  // 实际登录与公共中间件提供身份，已有 mock 支付商代替外部付款网络。
  const post = (path: string, body: unknown = {}) => app.request(`${ORIGIN}${path}`, {
    method: 'POST', headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
  }, env)
  const get = (path: string) => app.request(`${ORIGIN}${path}`, { headers: { cookie } }, env)
  const login = async (email: string) => {
    const response = await post('/api/auth/dev-login', { email })
    cookie = response.headers.get('set-cookie')!.split(';')[0]!
  }
  const checkout = async () => (await (await post('/api/checkout', { packageId: site.packages[0]!.id })).json() as { orderId: string }).orderId
  beforeEach(async () => {
    sqlite = new DatabaseSync(':memory:')
    migrate(sqlite)
    cookie = ''
    // 测试显式提供限流能力，不能依赖产品缺配置放行。
    env = { AUTH_LIMITER: { limit: async () => ({ success: true }) }, DB: d1Shim(sqlite), KV: kvShim(), APP_ENV: 'development', SITE_URL: ORIGIN,
      PAYMENT_PROVIDER: 'mock', ADMIN_EMAILS: '', SESSION_SECRET: 'test-session-secret-0123456789abcdef' } as unknown as Env
    await login('billing@example.com')
  })
  afterEach(() => sqlite.close())

  it('未登录拒绝订单和全部订阅操作', async () => {
    cookie = ''
    for (const path of ['/api/orders', '/api/orders/missing', '/api/subscription']) expect((await get(path)).status).toBe(401)
    for (const path of ['/api/orders/missing/reconcile', '/api/subscription/cancel', '/api/subscription/resume', '/api/subscription/portal']) {
      expect((await post(path)).status).toBe(401)
    }
  })

  it('订单列表、详情和主动查单均限定当前身份', async () => {
    const orderId = await checkout()
    const ownerCookie = cookie
    await login('other@example.com')
    expect(await (await get('/api/orders')).json()).toEqual({ orders: [] })
    expect((await get(`/api/orders/${orderId}`)).status).toBe(404)
    expect((await post(`/api/orders/${orderId}/reconcile`)).status).toBe(404)
    cookie = ownerCookie
    expect(await (await get('/api/orders')).json()).toMatchObject({ orders: [{ id: orderId, status: 'pending' }] })
    expect(await (await get(`/api/orders/${orderId}`)).json()).toMatchObject({ order: { id: orderId } })
  })

  it('忽略浏览器付款字段，查单读取支付商结果并幂等入账', async () => {
    const orderId = await checkout()
    expect((await post('/api/mock-payments/complete', { orderId, outcome: 'paid', deliver: false })).status).toBe(200)
    const response = await post(`/api/orders/${orderId}/reconcile`, { status: 'failed', amountCents: 1, credits: 99999 })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ reconcile: 'processed', order: { status: 'paid' }, credits: site.packages[0]!.credits })
    expect(await (await post(`/api/orders/${orderId}/reconcile`)).json()).toMatchObject({ reconcile: 'skipped', credits: site.packages[0]!.credits })
    expect(sqlite.prepare('SELECT delta, idempotency_key FROM credit_ledger WHERE ref_id = ?').all(orderId))
      .toEqual([{ delta: site.packages[0]!.credits, idempotency_key: `order:${orderId}` }])
    expect(sqlite.prepare('SELECT status FROM payment_events WHERE order_id = ?').all(orderId)).toEqual([{ status: 'processed' }])
  })

  it('订阅取消、恢复和门户只操作本人订阅，保留语言回跳', async () => {
    const user = sqlite.prepare('SELECT id FROM users').get() as { id: string }
    const now = new Date().toISOString()
    sqlite.prepare(`INSERT INTO subscriptions (id, user_id, provider, provider_subscription_id, plan_id, interval,
      credits_per_month, amount_cents, currency, status, current_period_end, created_at, updated_at)
      VALUES ('sub_owner', ?, 'mock', 'provider_sub', 'monthly', 'month', 100, 1490, 'USD', 'active', '2099-01-01', ?, ?)`)
      .run(user.id, now, now)
    const ownerCookie = cookie
    await login('other@example.com')
    expect(await (await get('/api/subscription')).json()).toMatchObject({ subscription: null })
    for (const action of ['cancel', 'resume', 'portal']) expect((await post(`/api/subscription/${action}`)).status).toBe(404)
    cookie = ownerCookie
    expect(await (await post('/api/subscription/cancel')).json()).toMatchObject({ subscription: { id: 'sub_owner', cancelAtPeriodEnd: true } })
    expect(await (await post('/api/subscription/resume')).json()).toMatchObject({ subscription: { cancelAtPeriodEnd: false } })
    expect(await (await post('/api/subscription/portal', { locale: 'zh' })).json()).toEqual({ url: '/zh/dashboard/billing#mock-portal' })
    expect(sqlite.prepare('SELECT cancel_at_period_end FROM subscriptions').get()).toEqual({ cancel_at_period_end: 0 })
  })
})
