import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { site, sellingPlans } from '../../src/config/site'
import { readSessionUser } from '../../src/server/accounts/session-request'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import * as payments from '../../src/server/payments'
import { processPaymentEvent } from '../../src/server/orders'
import type { PaymentProvider } from '../../src/server/payments/types'
import { createCheckoutRoutes } from '../../src/server/routes/checkout'
import { checkoutRoutes } from '../../src/server/platform/workers-checkout-routes'
import { createD1CheckoutStore, createPostgresCheckoutStore } from '../../src/server/platform/database/checkout-store'
import { createD1SubscriptionAccountStore, createPostgresSubscriptionAccountStore } from '../../src/server/platform/database/subscription-account-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { DEFAULT_SETTINGS } from '../../src/server/settings'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const ORIGIN = 'http://localhost'
const pack = site.packages[0]!
const attribution = Buffer.from(JSON.stringify({ last: { utm_source: 'newsletter', utm_medium: 'email', utm_campaign: 'launch' } })).toString('base64url')
afterEach(() => vi.restoreAllMocks())
/** 同一真实认证宿主支持旧默认路由和原生工厂，支付商仅隔离外部网络。 */
async function setup(backend: BusinessBackend, legacy = false) {
  const h = await createBusinessHarness(backend)
  await h.database.execute("INSERT INTO users(id,email,country,locale,created_at) VALUES ('owner','owner@example.com','CA','en','2026-01-01')")
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  await sessions.create({ id: await sha256Hex('owner'), userId: 'owner', expiresAt: '2099-01-01', createdAt: '2026-01-01', userAgent: null, ip: null })
  const checkout = h.d1 ? createD1CheckoutStore(h.d1) : createPostgresCheckoutStore(h.pool!)
  const subscriptions = h.d1 ? createD1SubscriptionAccountStore(h.d1) : createPostgresSubscriptionAccountStore(h.pool!)
  const payment = { store: createPaymentStore(h.d1 ? { backend: 'd1', database: h.d1 } : { backend: 'postgres', pool: h.pool! }),
    siteDomain: site.domain, expectedProductId: () => null, referralCredits: async () => 0, notifyPaid: async () => {} }
  const createCheckout = vi.fn<PaymentProvider['createCheckout']>(async () => ({ sessionId: 'remote', url: 'https://pay.example/checkout' }))
  const provider: PaymentProvider = { id: 'mock', createCheckout }
  const settings = { ...DEFAULT_SETTINGS }
  const limit = vi.fn(async (_key: string) => {})
  const metadata = new WeakMap<Request, { country: string | null }>()
  let metadataReads = 0
  const trustedMetadata = (request: Request) => { metadataReads++; return metadata.get(request) ?? { country: null } }
  let caught: unknown
  const host = new Hono<AppContext>()
  host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
    (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  host.use('*', async (c, next) => {
    c.set('authentication', { sessions, signup, adminEmails: [], readLoginSettings: async () => settings })
    if (c.req.header('origin') !== ORIGIN) throw new ApiError(403, 'bad_origin')
    c.set('user', legacy ? await loadSessionUser(c) : await readSessionUser(c.req.raw, { sessions, cookieName: 'sid' }))
    // 原生宿主明确cookie策略，路由不允许再访问Cloudflare环境。
    if (!legacy) Object.defineProperty(c, 'env', { get() { throw new Error('native checkout must not read Env') } })
    await next()
  })
  // 只有旧默认入口装配真实D1环境；native请求不构造Env。
  const env = legacy ? { APP_ENV: 'development', SITE_URL: 'https://site.example/', DB: h.d1, KV: h.kv, PAYMENT_PROVIDER: 'mock', AUTH_LIMITER: { async limit() { return { success: true } } } } as unknown as Env : undefined
  if (legacy) vi.spyOn(payments, 'getPaymentProvider').mockReturnValue(provider)
  host.route('/', legacy ? checkoutRoutes : createCheckoutRoutes<AppContext>({ checkout, subscriptions, trustedMetadata,
    loadSettings: async () => settings, providerFor: () => provider, limit, siteUrl: 'https://site.example/' }))
  const request = (body: unknown = { packageId: pack.id }, user = 'owner', origin = ORIGIN, country: string | null = null, forgedCountry?: string, attributionHeader?: string) => {
    const request = new Request(ORIGIN + '/api/checkout', { method: 'POST', headers: { origin, cookie: user ? `sid=${user}; vt_attr=${attribution}` : '', 'content-type': 'application/json', ...(forgedCountry ? { 'cf-ipcountry': forgedCountry } : {}), ...(attributionHeader === undefined ? {} : { 'X-VT-Attribution': attributionHeader }) }, body: JSON.stringify(body) })
    metadata.set(request, { country })
    return legacy ? host.request(request, undefined, env) : host.request(request)
  }
  return { ...h, metadataReads: () => metadataReads, checkout, settings, createCheckout, limit, request, caught: () => caught,
    async pay(input: Parameters<PaymentProvider['createCheckout']>[0]) {
      return processPaymentEvent(payment, 'mock', { kind: 'paid', eventId: `paid:${input.order.id}`, eventType: 'paid',
        orderId: input.order.id, providerOrderId: 'remote', providerPaymentId: `payment:${input.order.id}`,
        paidAmount: (pack.priceCents / 100).toFixed(2), paidAmountCents: pack.priceCents, paidCurrency: pack.currency, packageId: pack.id }, '{}')
    } }
}
/** 触发器真实拒绝指定数据库步骤；不替换业务函数或伪造账务结果。 */
async function rejectWrite(h: Awaited<ReturnType<typeof setup>>, kind: 'session' | 'failed' | 'insert') {
  await h.database.execute('CREATE TABLE checkout_tail(ok INTEGER CONSTRAINT unknown_checkout_tail CHECK(ok=1))')
  const action = kind === 'insert' ? 'INSERT' : kind === 'session' ? 'UPDATE OF provider_session_id' : 'UPDATE OF status'
  const condition = kind === 'failed' ? "WHEN NEW.status='failed'" : ''
  if (h.d1) await h.database.execute(`CREATE TRIGGER reject_checkout BEFORE ${action} ON orders ${condition}
    BEGIN INSERT INTO checkout_tail VALUES (0); END`)
  else {
    await h.database.execute(`CREATE OR REPLACE FUNCTION reject_checkout() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN INSERT INTO checkout_tail VALUES (0); RETURN NEW; END $$`)
    await h.database.execute(`CREATE TRIGGER reject_checkout BEFORE ${action} ON orders FOR EACH ROW ${kind === 'failed' ? "WHEN (NEW.status='failed')" : ''} EXECUTE FUNCTION reject_checkout()`)
  }
}
for (const [backend, legacy] of [['d1', true], ['d1', false], ['postgres', false]] as const) {
  it(`${legacy ? '旧默认入口' : `native ${backend}`}：真实已付款回调后session写失败不得覆盖paid`, async () => {
    const h = await setup(backend, legacy)
    try {
      await rejectWrite(h, 'session')
      h.createCheckout.mockImplementation(async input => { await h.pay(input); return { sessionId: 'remote', url: 'https://pay.example' } })
      expect((await h.request()).status).toBe(500)
      expect(await h.database.query('SELECT status FROM orders')).toEqual([{ status: 'paid' }])
      expect(await h.database.query('SELECT delta FROM credit_ledger')).toEqual([{ delta: pack.credits }])
      expect((h.caught() as Error).message).toContain('unknown_checkout_tail')
    } finally { await h.close() }
  })
  it(`${legacy ? '旧默认入口' : `native ${backend}`}：失败标记再失败不能覆盖支付商原错`, async () => {
    const h = await setup(backend, legacy)
    try {
      await rejectWrite(h, 'failed')
      const original = new Error('Provider request failed')
      h.createCheckout.mockRejectedValue(original)
      expect((await h.request()).status).toBe(500)
      expect(h.caught()).toBe(original)
      expect((h.caught() as Error).stack).toBe(original.stack)
      expect(await h.database.query('SELECT status FROM orders')).toEqual([{ status: 'pending' }])
    } finally { await h.close() }
  })
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} 下单HTTP`, () => {
  it('同router按可信国家逐请求归因，伪CF头不覆盖，null仅回退本人国家', async () => {
    const h = await setup(backend)
    try {
      for (const country of ['CN', 'DE', null]) expect((await h.request(undefined, 'owner', ORIGIN, country, 'US')).status).toBe(200)
      await h.database.execute("UPDATE users SET country=NULL WHERE id='owner'")
      expect((await h.request(undefined, 'owner', ORIGIN, null, 'US')).status).toBe(200)
      const countries = await h.database.query<{ country: string | null }>('SELECT country FROM orders')
      expect(countries.map(row => row.country).sort()).toEqual(['CA', 'CN', 'DE', null])
      expect(h.metadataReads()).toBe(4)
      expect(h.createCheckout).toHaveBeenCalledTimes(4)
      expect(await h.database.query('SELECT DISTINCT user_id,source,medium,campaign,status FROM orders')).toEqual([{ user_id: 'owner', source: 'newsletter', medium: 'email', campaign: 'launch', status: 'pending' }])
      expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
      expect(await h.database.query('SELECT * FROM credit_grants')).toEqual([])
      expect(await h.database.query("SELECT credits FROM users WHERE id='owner'")).toEqual([{ credits: 0 }])
    } finally { await h.close() }
  })
  it('服务端定价与本人归因，zh/en/非法locale保留回跳及持久化语义', async () => {
    const h = await setup(backend)
    try {
      for (const [locale, stored, prefix] of [['zh', 'zh', '/zh'], ['invalid', 'zh', ''], ['en', 'en', '']]) {
        const response = await h.request({ packageId: pack.id, locale, amountCents: 1, credits: 99999, userId: 'stranger', provider: 'stripe' })
        expect(response.status).toBe(200)
        const input = h.createCheckout.mock.calls.at(-1)![0]
        expect(input.order).toMatchObject({ packageId: pack.id, credits: pack.credits, amountCents: pack.priceCents, currency: pack.currency })
        expect(input.user).toMatchObject({ id: 'owner', email: 'owner@example.com' })
        expect(input.successUrl).toBe(`https://site.example${prefix}/checkout/success?order=${input.order.id}`)
        expect(input.cancelUrl).toBe(`https://site.example${prefix}/pricing`)
        expect(await h.database.query("SELECT locale FROM users WHERE id='owner'")).toEqual([{ locale: stored }])
      }
      expect(await h.database.query('SELECT DISTINCT user_id,provider,source,medium,campaign,country,status,provider_session_id FROM orders'))
        .toEqual([{ user_id: 'owner', provider: 'mock', source: 'newsletter', medium: 'email', campaign: 'launch', country: 'CA', status: 'pending', provider_session_id: 'remote' }])
      expect(h.limit).toHaveBeenCalledWith('checkout:owner')
      h.createCheckout.mockResolvedValueOnce({ sessionId: null, url: 'https://pay.example/without-session' })
      expect((await h.request()).status).toBe(200)
      expect(await h.database.query('SELECT provider_session_id FROM orders WHERE provider_session_id IS NULL')).toEqual([{ provider_session_id: null }])
    } finally { await h.close() }
  })
  it('认证/CSRF/动态暂停及维护拒绝，管理员沿现有例外放行', async () => {
    const h = await setup(backend)
    try {
      expect((await h.request({}, '')).status).toBe(401)
      expect((await h.request({}, 'owner', 'https://evil.test')).status).toBe(403)
      h.settings.checkoutPaused = true
      expect((await h.request()).status).toBe(503)
      h.settings.checkoutPaused = false
      h.settings.maintenance = true
      expect((await h.request()).status).toBe(503)
      expect(h.createCheckout).not.toHaveBeenCalled()
      await h.database.execute("UPDATE users SET role='admin' WHERE id='owner'")
      expect((await h.request()).status).toBe(200)
    } finally { await h.close() }
  })
  it('生效订阅拒绝新订阅，已取消且周期结束允许下单', async () => {
    const h = await setup(backend)
    try {
      const plan = sellingPlans[0]!
      expect(plan).toBeDefined()
      await h.database.execute(`INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,credits_per_month,
        amount_cents,currency,status,cancel_at_period_end,current_period_end,created_at,updated_at)
        VALUES ('sub','owner','mock','remote','plan','month',10,100,'USD','active',0,'2099-01-01','2026-01-01','2026-01-01')`)
      expect((await h.request({ packageId: plan.id })).status).toBe(409)
      expect(h.createCheckout).not.toHaveBeenCalled()
      await h.database.execute("UPDATE subscriptions SET cancel_at_period_end=1,current_period_end='2000-01-01'")
      expect((await h.request({ packageId: plan.id })).status).toBe(200)
    } finally { await h.close() }
  })
  it('pending插入失败不调用支付商；session尾CHECK失败标failed且保留错误堆栈', async () => {
    const h = await setup(backend)
    try {
      await rejectWrite(h, 'insert')
      expect((await h.request()).status).toBe(500)
      expect(h.createCheckout).not.toHaveBeenCalled()
      expect(await h.database.query('SELECT * FROM orders')).toEqual([])
      await h.database.execute('DROP TRIGGER reject_checkout' + (h.d1 ? '' : ' ON orders'))
      await h.database.execute('DROP TABLE checkout_tail')
      await rejectWrite(h, 'session')
      expect((await h.request()).status).toBe(500)
      expect(await h.database.query('SELECT status FROM orders')).toEqual([{ status: 'failed' }])
      expect((h.caught() as Error).message).toContain('unknown_checkout_tail')
      expect((h.caught() as Error).stack).toContain('unknown_checkout_tail')
      const original = new Error('Provider failed before session')
      h.createCheckout.mockRejectedValue(original)
      expect((await h.request()).status).toBe(500)
      expect(h.caught()).toBe(original)
      expect(await h.database.query('SELECT status FROM orders')).toEqual([{ status: 'failed' }, { status: 'failed' }])
    } finally { await h.close() }
  })
})

it('默认Workers继续读取可信CF国家，不消费原生metadata依赖', async () => {
  const h = await setup('d1', true)
  try {
    expect((await h.request(undefined, 'owner', ORIGIN, 'CN', 'US')).status).toBe(200)
    expect(await h.database.query('SELECT country FROM orders')).toEqual([{ country: 'US' }])
    expect(h.metadataReads()).toBe(0)
  } finally { await h.close() }
})


for (const backend of ['d1', 'postgres'] as const) it(`${backend}跨源归因显式字段优先，none或坏值不复活旧Cookie`, async () => {
  const h = await setup(backend)
  try {
    const signal = Buffer.from(JSON.stringify({ first: { utm_source: 'first-touch' },
      last: { utm_source: 'cross-api', utm_medium: 'social', utm_campaign: 'explicit' } })).toString('base64url')
    for (const value of [signal, 'none', 'malformed']) {
      expect((await h.request(undefined, 'owner', ORIGIN, 'DE', 'forged', value)).status).toBe(200)
    }
    const rows = await h.database.query<{ source: string; medium: string; campaign: string | null; country: string }>('SELECT source,medium,campaign,country FROM orders')
    expect(rows.filter(row => row.source === 'cross-api')).toEqual([{ source: 'cross-api', medium: 'social', campaign: 'explicit', country: 'DE' }])
    expect(rows.filter(row => row.source === 'direct')).toEqual([
      { source: 'direct', medium: 'none', campaign: null, country: 'DE' },
      { source: 'direct', medium: 'none', campaign: null, country: 'DE' },
    ])
    expect(rows).toHaveLength(3)
  } finally { await h.close() }
})
