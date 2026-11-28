import { createD1SettingsSaveStore } from '#/server/platform/database/d1-settings-save-store'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { site } from '#/config/site'
import { app } from '#/server/app'
import { ledgerStatements } from '#/server/credits'
import { d1Shim, kvShim, migrate } from './d1-sqlite'
import { createCheckoutRoutes } from '#/server/routes/checkout'
import { createD1CheckoutStore } from '#/server/platform/database/checkout-store'
import { DEFAULT_SETTINGS } from '#/server/settings'
import type { AppContext, UserRow } from '#/server/types'

const ORIGIN = 'http://localhost'
describe('积分与收银台 HTTP 入口', () => {
  let sqlite: DatabaseSync
  let env: Env
  let cookie: string
  let userId: string
  // 经过真实会话和公共中间件，支付边界使用系统已有的 mock 适配。
  const post = (path: string, body: unknown) => app.request(`${ORIGIN}${path}`, {
    method: 'POST', headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
  }, env)
  const get = (path: string) => app.request(`${ORIGIN}${path}`, { headers: { cookie } }, env)
  const countOrders = () => sqlite.prepare('SELECT COUNT(*) AS n FROM orders').get()
  beforeEach(async () => {
    sqlite = new DatabaseSync(':memory:')
    migrate(sqlite)
    cookie = ''
    // 显式提供允许的限流边界；配置缺失仍由真实运行时拒绝。
    env = { DB: d1Shim(sqlite), KV: kvShim(), APP_ENV: 'development', SITE_URL: ORIGIN,
      AUTH_LIMITER: { limit: async () => ({ success: true }) },
      PAYMENT_PROVIDER: 'mock', ADMIN_EMAILS: '', SESSION_SECRET: 'test-session-secret-0123456789abcdef' } as unknown as Env
    const login = await post('/api/auth/dev-login', { email: 'checkout@example.com' })
    cookie = login.headers.get('set-cookie')!.split(';')[0]!
    userId = (sqlite.prepare('SELECT id FROM users').get() as { id: string }).id
  })
  afterEach(() => { sqlite.close(); vi.restoreAllMocks() })

  it('未登录拒绝下单和积分查询，不创建订单', async () => {
    cookie = ''
    expect((await post('/api/checkout', { packageId: 'starter' })).status).toBe(401)
    expect((await get('/api/credits/ledger')).status).toBe(401)
    expect(countOrders()).toEqual({ n: 0 })
  })

  it.each(['provider', 'saveSession'])('下单%s故障后标记再次失败，保留原错并记录真实数据库次生错误', async phase => {
    const primary = new Error('checkout unavailable')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const checkout = createD1CheckoutStore(env.DB)
    let secondary: unknown, caught: unknown
    const mark = checkout.markFailed
    checkout.markFailed = async command => {
      try { return await mark(command) } catch (error) { secondary = error; throw error }
    }
    if (phase === 'saveSession') checkout.saveSession = async () => { throw primary }
    sqlite.exec(`CREATE TRIGGER reject_failed BEFORE UPDATE OF status ON orders WHEN NEW.status='failed'
      BEGIN SELECT RAISE(ABORT,'failure marking unavailable'); END`)
    const host = new Hono<AppContext>()
    host.use('*', async (c, next) => {
      c.set('user', sqlite.prepare('SELECT * FROM users WHERE id=?').get(userId) as unknown as UserRow)
      await next()
    })
    host.onError((error, c) => { caught = error; return c.json({ error: 'internal_error' }, 500) })
    host.route('/', createCheckoutRoutes<AppContext>({ checkout, siteUrl: ORIGIN,
      subscriptions: { latest: async () => null, live: async () => null, setCancel: async () => null },
      loadSettings: async () => DEFAULT_SETTINGS, limit: async () => {}, trustedMetadata: () => ({ country: null }),
      providerFor: () => ({ id: 'mock', createCheckout: async () => {
        if (phase === 'provider') throw primary
        return { sessionId: 'checkout-session', url: 'https://checkout.example' }
      } }),
    }))
    const response = await host.request(`${ORIGIN}/api/checkout`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ packageId: site.packages[0]!.id }) })
    expect(response.status).toBe(500)
    expect(caught).toBe(primary)
    expect(secondary).toBeInstanceOf(Error)
    const order = sqlite.prepare('SELECT id,status FROM orders').get()!
    expect(order.status).toBe('pending')
    expect(log).toHaveBeenCalledWith('Checkout failure marking failed', { orderId: order.id }, secondary)
  })

  it('暂停收款拒绝普通用户，不创建订单', async () => {
    // 登录已缓存初始设置；通过原生保存换版，不能靠直接写缓存控制业务。
    await createD1SettingsSaveStore(env.DB).save({ adminId: 'settings-fixture', patch: { checkoutPaused: true }, now: '2026-10-27' })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const response = await post('/api/checkout', { packageId: 'starter' })
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'checkout_paused' })
    expect(countOrders()).toEqual({ n: 0 })
  })

  it('忽略浏览器价格和付款状态，以服务器套餐建立待支付订单并保留中文回跳', async () => {
    const pack = site.packages[0]!
    const response = await post('/api/checkout', {
      packageId: pack.id, locale: 'zh', amountCents: 1, credits: 99999, status: 'paid', currency: 'CNY',
    })
    expect(response.status).toBe(200)
    const body = await response.json() as { orderId: string; url: string }
    expect(body.url).toBe(`/zh/checkout/mock?order=${body.orderId}`)
    expect(sqlite.prepare('SELECT user_id, amount_cents, credits, currency, status, provider_session_id FROM orders WHERE id = ?').get(body.orderId))
      .toEqual({ user_id: userId, amount_cents: pack.priceCents, credits: pack.credits, currency: pack.currency,
        status: 'pending', provider_session_id: `mock_${body.orderId}` })
    expect(sqlite.prepare('SELECT locale FROM users WHERE id = ?').get(userId)).toEqual({ locale: 'zh' })
  })

  it('积分查询只返回会话本人的流水与到期批次', async () => {
    const firstCookie = cookie
    await env.DB.batch(ledgerStatements(env.DB, { userId, delta: 20, reason: 'purchase', idempotencyKey: 'order:first', expiresAt: '2099-01-01T00:00:00.000Z' }))
    const login = await post('/api/auth/dev-login', { email: 'other@example.com' })
    cookie = login.headers.get('set-cookie')!.split(';')[0]!
    const other = (sqlite.prepare('SELECT id FROM users WHERE email = ?').get('other@example.com') as { id: string }).id
    await env.DB.batch(ledgerStatements(env.DB, { userId: other, delta: 70, reason: 'purchase', idempotencyKey: 'order:other', expiresAt: '2099-01-01T00:00:00.000Z' }))
    cookie = firstCookie
    const ledger = await (await get(`/api/credits/ledger?userId=${other}`)).json() as { balance: number; entries: { delta: number }[] }
    expect(ledger.balance).toBe(20)
    expect(ledger.entries.map((entry) => entry.delta)).toEqual([20])
    const expiring = await (await get(`/api/credits/expiring?userId=${other}`)).json() as { expiring: { credits: number }[] }
    expect(expiring.expiring.map((entry) => entry.credits)).toEqual([20])
  })
})
