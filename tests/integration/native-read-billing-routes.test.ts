import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { expect, it } from 'vitest'
import { site } from '../../src/config/site'
import { integrationTargets } from '../../vitest.integration.config'
import { createBusinessHarness } from './business-harness'
import { createNativeServices } from '../../src/server/platform/native-services'
import { createNativeNotifications } from '../../src/server/platform/native-notifications'
import { createNativeReadBillingRoutes } from '../../src/server/platform/native-read-billing-routes'
import { createApiRedis } from '../../src/server/platform/redis-api'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { readSessionUser } from '../../src/server/accounts/session-request'
import { installHttpSecurity } from '../../src/server/http-application'
import { sha256Hex } from '../../src/server/util'
import type { AppContext } from '../../src/server/types'
import type { PublicUser } from '../../src/shared/contracts'

/** 只组装本叶八组；未冒称完整17组应用。全部会话、限流、支付和通知均使用真实服务。 */
async function setup(production = false) {
  const h = await createBusinessHarness('postgres')
  const redis = createApiRedis(integrationTargets(process.env).redisUrl)
  const project = `native-billing-${randomUUID()}`
  const services = createNativeServices({ database: h.pool!, redis }, { project,
    payment: { APP_ENV: production ? 'production' : 'development', PAYMENT_PROVIDER: 'mock' } })
  const notifications = createNativeNotifications(h.pool!, { email: { siteUrl: 'http://localhost' }, adminEmails: 'admin@example.com', chatWebhookUrl: undefined })
  try {
    await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('owner','owner@example.com','2026'),('other','other@example.com','2026')")
    const sessions = createPostgresSessionStore(h.pool!)
    for (const id of ['owner', 'other']) await sessions.create({ id: await sha256Hex(id), userId: id,
      expiresAt: '2099', createdAt: '2026', userAgent: null, ip: null })
    const metadata = new WeakMap<Request, { clientIp: string | null; country: string | null }>()
    const groups = createNativeReadBillingRoutes({ pool: h.pool!, redis }, services, notifications, {
      project, siteUrl: 'http://localhost', production, secureCookie: false, indexable: false,
      client: { googleClientId: null, devLogin: !production, paymentProvider: 'mock', turnstileSiteKey: null },
      turnstile: {}, authLimit: { count: 50, seconds: 60 }, diagnosticsLimit: { count: 50, seconds: 60 },
      trustedMetadata: request => metadata.get(request) ?? { clientIp: null, country: null },
    })
    const app = new Hono<AppContext>()
    installHttpSecurity(app, { trustedOrigins: ['http://localhost'], readSession: request => readSessionUser(request, { sessions, cookieName: 'sid' }) })
    app.use('*', async (c, next) => { Object.defineProperty(c, 'env', { get() { throw new Error('native billing must not read Env') } }); await next() })
    for (const router of Object.values(groups)) app.route('/', router)
    const request = (path: string, options: { user?: string; body?: unknown; ip?: string; origin?: string } = {}) => {
      const request = new Request(`http://localhost${path}`, { method: options.body === undefined ? 'GET' : 'POST',
        headers: { origin: options.origin ?? 'http://localhost', cookie: `sid=${options.user ?? 'owner'}`,
          'content-type': 'application/json', 'cf-connecting-ip': '127.0.0.1', 'cf-ipcountry': 'US' },
        body: options.body === undefined ? undefined : JSON.stringify(options.body) })
      metadata.set(request, { clientIp: options.ip ?? '127.0.0.1', country: 'DE' })
      return app.request(request)
    }
    return { h, request, async close() {
      try {
        await services.cache.clear()
        await redis.run(async client => {
          const keys = await client.keys(`rate:${encodeURIComponent(project)}:*`)
          if (keys.length) await client.del(...keys)
        })
      } finally { try { await redis.close() } finally { await h.close() } }
    } }
  } catch (error) { try { await redis.close() } finally { await h.close() }; throw error }
}

it('真实session/me与全读取组不访问Env，订阅缺失是null而非宿主错误', async () => {
  const f = await setup()
  try {
    const me = await f.request('/api/me')
    expect(me.status).toBe(200)
    expect((await me.json() as { user: PublicUser }).user.id).toBe('owner')
    const subscription = await f.request('/api/subscription')
    expect(subscription.status).toBe(200)
    expect(await subscription.json()).toEqual({ subscription: null, canResume: false, canPortal: false })
    for (const path of ['/api/orders', '/api/credits/ledger', '/api/credits/expiring']) expect((await f.request(path)).status).toBe(200)
    expect((await f.request('/robots.txt')).status).toBe(200)
  } finally { await f.close() }
})

it('真实下单→Redis漏回调付款事实→查单恢复，重复付款/查单仅一次三账与真实付款通知', async () => {
  const f = await setup()
  try {
    const pack = site.packages[0]
    const checkout = await f.request('/api/checkout', { body: { packageId: pack.id, locale: 'en' } })
    expect(checkout.status).toBe(200)
    const { orderId } = await checkout.json() as { orderId: string }
    const body = { orderId, outcome: 'paid', eventId: 'native-paid', deliver: false }
    expect((await f.request('/api/mock-payments/complete', { body })).status).toBe(200)
    expect(await f.h.database.query('SELECT credits FROM users WHERE id=$1', ['owner'])).toEqual([{ credits: 0 }])
    expect((await f.request(`/api/orders/${orderId}/reconcile`, { body: {} })).status).toBe(200)
    expect((await f.request('/api/mock-payments/complete', { body: { ...body, deliver: true } })).status).toBe(200)
    expect((await f.request(`/api/orders/${orderId}/reconcile`, { body: {} })).status).toBe(200)
    expect(await f.h.database.query('SELECT credits FROM users WHERE id=$1', ['owner'])).toEqual([{ credits: pack.credits }])
    expect(await f.h.database.query('SELECT delta,idempotency_key FROM credit_ledger')).toEqual([{ delta: pack.credits, idempotency_key: `order:${orderId}` }])
    expect(await f.h.database.query('SELECT remaining FROM credit_grants')).toEqual([{ remaining: pack.credits }])
    expect(await f.h.database.query('SELECT status,country FROM orders WHERE id=$1', [orderId])).toEqual([{ status: 'paid', country: 'DE' }])
    const outbox = await f.h.database.query('SELECT dedupe_key,status FROM email_outbox')
    expect(outbox).toEqual([{ dedupe_key: `order_paid:${orderId}`, status: 'skipped' }])
    expect((await f.request(`/api/orders/${orderId}`, { user: 'other' })).status).toBe(404)
    expect((await f.request('/api/checkout', { body: { packageId: pack.id }, origin: 'https://evil.example' })).status).toBe(403)
  } finally { await f.close() }
})

it('可信远端伪CF与production本机mock均404，拒绝时无订单与账务', async () => {
  for (const production of [false, true]) {
    const f = await setup(production)
    try {
      expect((await f.request('/api/mock-payments/complete', { body: { orderId: 'absent' }, ip: production ? '127.0.0.1' : '203.0.113.9' })).status).toBe(404)
      expect(await f.h.database.query('SELECT * FROM orders')).toEqual([])
      expect(await f.h.database.query('SELECT * FROM credit_ledger')).toEqual([])
    } finally { await f.close() }
  }
})
