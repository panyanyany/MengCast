import { randomUUID } from 'node:crypto'
import { integrationTargets } from '../../vitest.integration.config'
import { createApiRedis } from '../../src/server/platform/redis-api'
import { createRedisRateLimit } from '../../src/server/platform/redis-rate-limit'
import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { describe, expect, it, vi } from 'vitest'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import * as payments from '../../src/server/payments'
import type { PaymentProvider } from '../../src/server/payments/types'
import { createSubscriptionRoutes } from '../../src/server/routes/subscriptions'
import { subscriptionRoutes } from '../../src/server/platform/workers-subscriptions-routes'
import { createD1SubscriptionAccountStore, createPostgresSubscriptionAccountStore } from '../../src/server/platform/database/subscription-account-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import { DEFAULT_SETTINGS } from '../../src/server/settings'
import { effectiveStatus, latestSubscription, liveSubscription } from '../../src/server/subscriptions'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const ORIGIN = 'http://localhost'
/** 原生认证与订阅运行于真实数据库；支付商及限流只隔离外部系统。 */
async function setup(backend: BusinessBackend, legacy = false) {
  const h = await createBusinessHarness(backend)
  // 默认Workers必须提供实际限流能力；显式原生分支保留原拒绝行为测试。
  const redis = legacy ? createApiRedis(integrationTargets(process.env).redisUrl) : undefined
  const project = `legacy-subscription-${randomUUID()}`
  const limiter = redis ? createRedisRateLimit(redis, project, 'auth', 100, 60) : undefined
  const close = async () => {
    try {
      if (redis) await redis.run(async client => {
        const keys = await client.keys(`rate:${encodeURIComponent(project)}:*`)
        if (keys.length) await client.del(...keys)
      })
    } finally { try { await redis?.close() } finally { await h.close() } }
  }
  await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('owner','owner@example.com','2026-01-01'),('other','other@example.com','2026-01-01')")
  await h.database.execute(`INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,provider_customer_id,plan_id,interval,
    credits_per_month,amount_cents,currency,status,current_period_end,created_at,updated_at)
    VALUES ('s','owner','mock','remote-s','customer','monthly','month',10,100,'USD','active','2099-01-01','2026-01-01','2026-01-01')`)
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  for (const userId of ['owner', 'other']) await sessions.create({ id: await sha256Hex(userId), userId,
    expiresAt: '2099-01-01', createdAt: '2026-01-01', userAgent: null, ip: null })
  const store = h.d1 ? createD1SubscriptionAccountStore(h.d1) : createPostgresSubscriptionAccountStore(h.pool!)
  const cancel = vi.fn(async function (this: PaymentProvider) { expect(this.id).toBe('mock') })
  const resume = vi.fn(async function (this: PaymentProvider) { expect(this.id).toBe('mock') })
  const portal = vi.fn<NonNullable<PaymentProvider['portalUrl']>>(async () => 'https://pay.example/portal')
  const provider: PaymentProvider = { id: 'mock', createCheckout: async () => { throw new Error('Unexpected checkout') },
    cancelSubscription: cancel, resumeSubscription: resume, portalUrl: portal }
  const limit = vi.fn(async (_key: string) => {})
  let caught: unknown
  const host = new Hono<AppContext>()
  host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
    (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  host.use('*', async (c, next) => {
    c.set('authentication', { sessions, signup, adminEmails: [], readLoginSettings: async () => DEFAULT_SETTINGS })
    if (c.req.header('origin') !== ORIGIN) throw new ApiError(403, 'bad_origin')
    c.set('user', await loadSessionUser(c))
    await next()
  })
  const env = legacy ? { AUTH_LIMITER: { limit: ({ key }: { key: string }) => limiter!.limit(key) }, DB: h.d1, SITE_URL: 'https://site.example/' } as Env : {} as Env
  if (legacy) vi.spyOn(payments, 'getOrderProvider').mockReturnValue(provider)
  host.route('/', legacy ? subscriptionRoutes : createSubscriptionRoutes<AppContext>({ store, providerFor: () => provider, limit, siteUrl: 'https://site.example/' }))
  const request = (action = '', body: unknown = {}, user = 'owner', origin = ORIGIN) => host.request(ORIGIN + '/api/subscription' + action, {
    method: action ? 'POST' : 'GET', headers: { origin, cookie: user ? `sid=${user}` : '', 'content-type': 'application/json' },
    ...(action ? { body: JSON.stringify(body) } : {}),
  }, env)
  return { ...h, close, store, provider, cancel, resume, portal, limit, request, caught: () => caught }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} 原生订阅HTTP`, () => {
  it('本人卡片与取消恢复幂等，绑定provider并写入一致状态时间', async () => {
    const h = await setup(backend)
    try {
      expect(await (await h.request()).json()).toMatchObject({ subscription: { id: 's', status: 'active', cancelAtPeriodEnd: false }, canResume: true, canPortal: true })
      for (const action of ['/cancel', '/cancel', '/resume', '/resume']) expect((await h.request(action)).status).toBe(200)
      expect(h.cancel).toHaveBeenCalledTimes(1)
      expect(h.resume).toHaveBeenCalledTimes(1)
      expect(h.cancel.mock.calls[0]).toEqual([{ providerSubscriptionId: 'remote-s', providerCustomerId: 'customer', user: { id: 'owner', email: 'owner@example.com' } }])
      const sub = await latestSubscription(h.store, 'owner')
      expect(sub).toMatchObject({ cancel_at_period_end: 0 })
      expect(sub!.state_at).toBe(sub!.updated_at)
      expect(sub!.state_at).not.toBeNull()
      expect(h.limit).toHaveBeenCalledWith('subscription:owner')
    } finally { await h.close() }
  })
  it('认证/CSRF/他人隔离及限流拒绝均不触发外部动作', async () => {
    const h = await setup(backend)
    try {
      expect((await h.request('/cancel', {}, '')).status).toBe(401)
      expect((await h.request('/cancel', {}, 'owner', 'https://evil.test')).status).toBe(403)
      expect((await h.request('/cancel', {}, 'other')).status).toBe(404)
      expect((await h.request('/portal', {}, 'other')).status).toBe(404)
      h.limit.mockRejectedValueOnce(new ApiError(429, 'rate_limited'))
      expect((await h.request('/cancel')).status).toBe(429)
      expect(h.cancel).not.toHaveBeenCalled()
      expect(h.portal).not.toHaveBeenCalled()
      expect(await (await h.request('', {}, 'other')).json()).toEqual({ subscription: null, canResume: false, canPortal: false })
      expect(await h.store.latest('owner')).toMatchObject({ cancel_at_period_end: 0, state_at: null })
    } finally { await h.close() }
  })
  it('provider失败保留原对象堆栈与本地状态；能力不足保持原409码', async () => {
    const h = await setup(backend)
    try {
      const original = new Error('Provider refused cancellation')
      h.cancel.mockRejectedValueOnce(original)
      expect((await h.request('/cancel')).status).toBe(500)
      expect(h.caught()).toBe(original)
      expect((h.caught() as Error).stack).toBe(original.stack)
      expect(await h.store.latest('owner')).toMatchObject({ cancel_at_period_end: 0, state_at: null })
      await h.database.execute('UPDATE subscriptions SET cancel_at_period_end=1')
      h.resume.mockRejectedValueOnce(original)
      expect((await h.request('/resume')).status).toBe(500)
      expect(h.caught()).toBe(original)
      expect(await h.store.latest('owner')).toMatchObject({ cancel_at_period_end: 1, state_at: null })
      await h.database.execute('UPDATE subscriptions SET cancel_at_period_end=0')
      delete h.provider.cancelSubscription
      expect(await (await h.request('/cancel')).json()).toEqual({ error: 'subscription_cancel_unsupported' })
      await h.database.execute('UPDATE subscriptions SET cancel_at_period_end=1')
      delete h.provider.resumeSubscription
      expect(await (await h.request('/resume')).json()).toEqual({ error: 'subscription_resume_in_portal' })
      delete h.provider.portalUrl
      const response = await h.request('/portal')
      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({ error: 'subscription_portal_unsupported' })
    } finally { await h.close() }
  })
  it('门户只传可信身份及locale回跳，latest包含终态而live遵循截止', async () => {
    const h = await setup(backend)
    try {
      for (const [locale, prefix] of [['zh', '/zh'], ['en', ''], ['invalid', '']]) {
        expect(await (await h.request('/portal', { locale, userId: 'other', email: 'fake@example.com' })).json()).toEqual({ url: 'https://pay.example/portal' })
        expect(h.portal.mock.calls.at(-1)).toEqual([{ providerSubscriptionId: 'remote-s', providerCustomerId: 'customer', user: { id: 'owner', email: 'owner@example.com' } }, `https://site.example${prefix}/dashboard/billing`])
      }
      const now = '2026-10-27T00:00:00.000Z'
      await h.database.execute(`UPDATE subscriptions SET cancel_at_period_end=1,current_period_end='${now}'`)
      expect(await liveSubscription(h.store, 'owner', now)).toMatchObject({ id: 's' })
      expect(effectiveStatus((await h.store.latest('owner'))!, now)).toBe('active')
      expect(await liveSubscription(h.store, 'owner', '2026-10-27T00:00:00.001Z')).toBeNull()
      expect(effectiveStatus((await h.store.latest('owner'))!, '2026-10-27T00:00:00.001Z')).toBe('canceled')
      await h.database.execute("UPDATE subscriptions SET status='expired'")
      expect(await (await h.request()).json()).toMatchObject({ subscription: { id: 's', status: 'expired' } })
      expect((await h.request('/cancel')).status).toBe(404)
      expect((await h.request('/portal')).status).toBe(200)
    } finally { await h.close() }
  })
  it('外部成功但真实CHECK拒绝本地写入时返回失败，保留状态且不承诺外部回滚', async () => {
    const h = await setup(backend)
    try {
      const before = await h.store.latest('owner')
      await h.database.execute('CREATE TABLE subscription_tail(ok INTEGER CONSTRAINT unknown_subscription_tail CHECK(ok=1))')
      if (h.d1) await h.database.execute('CREATE TRIGGER subscription_fault AFTER UPDATE ON subscriptions BEGIN INSERT INTO subscription_tail VALUES(0); END')
      else {
        await h.database.execute(`CREATE FUNCTION subscription_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO subscription_tail VALUES(0); RETURN NEW; END $$`)
        await h.database.execute('CREATE TRIGGER subscription_fault AFTER UPDATE ON subscriptions FOR EACH ROW EXECUTE FUNCTION subscription_fault()')
      }
      let original: unknown
      const setCancel = h.store.setCancel.bind(h.store)
      h.store.setCancel = async command => { try { return await setCancel(command) } catch (error) { original = error; throw error } }
      expect((await h.request('/cancel')).status).toBe(500)
      expect(h.cancel).toHaveBeenCalledTimes(1)
      expect(h.caught()).toBe(original)
      expect((h.caught() as Error).message).toContain('unknown_subscription_tail')
      expect((h.caught() as Error).stack).toBe((original as Error).stack)
      expect(await h.store.latest('owner')).toEqual(before)
    } finally { await h.close() }
  })
})

/** 默认入口继续使用原Env和原生D1，不要求调用方迁移。 */
it('Workers默认订阅入口保持卡片、取消与恢复兼容', async () => {
  const h = await setup('d1', true)
  try {
    expect(await (await h.request()).json()).toMatchObject({ subscription: { id: 's' } })
    expect((await h.request('/cancel')).status).toBe(200)
    expect((await h.request('/resume')).status).toBe(200)
    expect(h.cancel).toHaveBeenCalledTimes(1)
    expect(h.resume).toHaveBeenCalledTimes(1)
  } finally { vi.restoreAllMocks(); await h.close() }
})
