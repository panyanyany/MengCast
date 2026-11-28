import { randomUUID } from 'node:crypto'
import { ReplyError } from 'ioredis'
import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { describe, expect, it } from 'vitest'
import { readSessionUser } from '../../src/server/accounts/session-request'
import { createMockPaymentRoutes, type MockPaymentRouteDependencies } from '../../src/server/routes/mock-payments'

import { createD1BillingQueryStore, createPostgresBillingQueryStore } from '../../src/server/platform/database/billing-query-store'
import { createD1SubscriptionAccountStore, createPostgresSubscriptionAccountStore } from '../../src/server/platform/database/subscription-account-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import { createD1RefundStore } from '../../src/server/platform/database/d1-refund-store'
import { createPostgresRefundStore } from '../../src/server/platform/database/postgres-refund-store'
import { createD1ReconcileStore, createPostgresReconcileStore } from '../../src/server/platform/database/reconcile-store'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { reconcileOrder } from '../../src/server/reconcile'
import { processPaymentEvent } from '../../src/server/orders'
import { createMockPaidLookup, getOrderProvider, mockPaidKey, type MockPaidLookup } from '../../src/server/payments'
import { createApiRedis, type ApiRedis } from '../../src/server/platform/redis-api'
import { createRedisCache, redisCachePrefix } from '../../src/server/platform/redis-cache'
import { integrationTargets } from '../../vitest.integration.config'
import type { PaidEvent, PaymentProvider } from '../../src/server/payments/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import type { AppContext } from '../../src/server/types'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const ORIGIN = 'http://localhost'
/** 原生会话、付款、退款与订阅共用真实库；付款线索仅隔离外部支付网络。 */
async function setup(backend: BusinessBackend, lookup?: MockPaidLookup) {
  const h = await createBusinessHarness(backend)
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  for (const id of ['owner', 'other']) {
    await h.seed({ userId: id, orderId: `${id}-order`, generationId: `${id}-generation` })
    await sessions.create({ id: await sha256Hex(id), userId: id, expiresAt: '2099-01-01', createdAt: '2026-01-01', userAgent: null, ip: null })
  }
  const billing = h.d1 ? createD1BillingQueryStore(h.d1) : createPostgresBillingQueryStore(h.pool!)
  const account = h.d1 ? createD1SubscriptionAccountStore(h.d1) : createPostgresSubscriptionAccountStore(h.pool!)
  const store = createPaymentStore(h.d1 ? { backend: 'd1', database: h.d1 } : { backend: 'postgres', pool: h.pool! })
  const payment = { store, refunds: h.d1 ? createD1RefundStore(h.d1) : createPostgresRefundStore(h.pool!),
    siteDomain: 'local.example', expectedProductId: () => null, referralCredits: async () => 0, notifyPaid: async () => {} }
  const cues = new Map<string, PaidEvent>()
  let original: unknown
  let caught: unknown
  // 只观察原生边界抛出的同一对象，不替换事务或支付处理器。
  const commit = store.commit
  store.commit = async command => { try { return await commit(command) } catch (error) { original = error; throw error } }
  const host = new Hono<AppContext>()
  host.onError((error, c) => {
    caught = error
    return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
      (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode)
  })
  host.use('*', async (c, next) => {
    c.set('authentication', { sessions, signup, adminEmails: [], readLoginSettings: async () => ({ signupBonusCredits: 0, signupBonusValidDays: 30, referralRewardCredits: 0 }) })
    if (c.req.header('origin') !== ORIGIN) throw new ApiError(403, 'bad_origin')
    c.set('user', await readSessionUser(c.req.raw, { sessions, cookieName: 'sid' }))
    Object.defineProperty(c, 'env', { get() { throw new Error('Native mock payment must not read Env') } })
    await next()
  })
  host.route('/', createMockPaymentRoutes<AppContext>({ billing, account, payment,
    savePaidLookup: lookup ? lookup.save : async (id, event) => { cues.set(id, event) },
  }, { production: false, trustedClientIp: () => null }))
  const request = (body: Record<string, unknown>, endpoint = 'complete', user = 'owner', origin = ORIGIN) =>
    host.request(`${ORIGIN}/api/mock-payments/${endpoint}`, { method: 'POST',
      headers: { origin, cookie: user ? `sid=${user}` : '', 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
  return { ...h, request, billing, account, cues, payment, caught: () => caught, original: () => original }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} 开发支付HTTP`, () => {
  it('本人付费重放保持一笔，失败与退款经统一原生入口', async () => {
    const h = await setup(backend)
    try {
      const paid = { orderId: 'owner-order', outcome: 'paid', eventId: 'paid' }
      expect(await (await h.request(paid)).json()).toMatchObject({ status: 'processed' })
      expect(await (await h.request(paid)).json()).toMatchObject({ status: 'duplicate' })
      expect(await (await h.request({ ...paid, eventId: 'another-paid' })).json()).toMatchObject({ status: 'duplicate' })
      expect(await h.database.query('SELECT delta,idempotency_key FROM credit_ledger')).toEqual([{ delta: 10, idempotency_key: 'order:owner-order' }])
      expect(await (await h.request({ orderId: 'other-order', outcome: 'failed' }, 'complete', 'other')).json()).toMatchObject({ status: 'processed' })
      expect((await h.billing.findOrder('other-order', 'other'))?.status).toBe('failed')
      expect(await (await h.request({ orderId: 'owner-order', outcome: 'refunded', eventId: 'refund' })).json()).toMatchObject({ status: 'processed' })
      expect(await h.billing.balance('owner')).toBe(0)
      expect((await h.billing.findOrder('owner-order', 'owner'))?.status).toBe('refunded')
      expect((await h.database.query<{ remaining: number }>('SELECT remaining FROM credit_grants')).reduce((sum, row) => sum + row.remaining, 0)).toBe(0)
    } finally { await h.close() }
  })

  it('匿名、CSRF、陌生订单与非mock订单拒绝，不落事件或线索', async () => {
    const h = await setup(backend)
    try {
      for (const endpoint of ['complete', 'subscription']) {
        expect((await h.request({}, endpoint, '')).status).toBe(401)
        expect((await h.request({}, endpoint, 'owner', 'http://evil.test')).status).toBe(403)
      }
      expect((await h.request({ orderId: 'other-order' })).status).toBe(404)
      await h.database.execute("UPDATE orders SET provider='dodo' WHERE id='owner-order'")
      expect((await h.request({ orderId: 'owner-order' })).status).toBe(404)
      expect((await h.request({ action: 'renew' }, 'subscription')).status).toBe(404)
      expect(await h.database.query('SELECT * FROM payment_events')).toEqual([])
      expect(h.cues.size).toBe(0)
    } finally { await h.close() }
  })

  it('丢失webhook只存明确线索，真实对账后才入账；非paid不可延后投递', async () => {
    const h = await setup(backend)
    try {
      for (const outcome of ['failed', 'refunded']) expect((await h.request({ orderId: 'owner-order', outcome, deliver: false })).status).toBe(400)
      expect(await (await h.request({ orderId: 'owner-order', deliver: false })).json()).toMatchObject({ status: 'stored' })
      expect(await h.billing.balance('owner')).toBe(0)
      expect(await h.database.query('SELECT * FROM payment_events')).toEqual([])
      const cue = h.cues.get('owner-order')!
      expect(cue.eventId).toBe('reconcile:mock_pay_owner-order')
      const provider: PaymentProvider = { id: 'mock', createCheckout: async () => { throw new Error('Unused') },
        fetchPaidEvent: async input => input.id === 'owner-order' ? { event: cue, raw: cue } : null }
      expect(await reconcileOrder({ payment: h.payment, providerFor: () => provider,
        store: h.d1 ? createD1ReconcileStore(h.d1) : createPostgresReconcileStore(h.pool!),
      }, (await h.billing.findOrder('owner-order', 'owner'))!)).toBe('processed')
      expect(await h.billing.balance('owner')).toBe(10)
    } finally { await h.close() }
  })

  it('金额异常、折扣、孤单与其他站点保留原事件构造', async () => {
    const h = await setup(backend)
    try {
      expect(await (await h.request({ orderId: 'owner-order', paidAmountCents: 50, eventId: 'bad' })).json()).toMatchObject({ status: 'mismatch' })
      expect(await (await h.request({ orderId: 'owner-order', paidAmountCents: 50, discounted: true, eventId: 'discount' })).json()).toMatchObject({ status: 'processed' })
      expect(await (await h.request({ orderId: 'other-order', orphan: true, eventId: 'orphan' }, 'complete', 'other')).json()).toMatchObject({ status: 'orphan' })
      expect(await (await h.request({ orderId: 'other-order', orphan: true, site: 'another.example', eventId: 'site' }, 'complete', 'other')).json()).toMatchObject({ status: 'ignored' })
      expect(await h.billing.balance('owner')).toBe(10)
      expect(await h.billing.balance('other')).toBe(0)
    } finally { await h.close() }
  })

  it('真实订阅首付、续费及乱序状态，陌生人与非mock订阅不能操作', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute("UPDATE orders SET package_id='monthly',credits=60,amount_cents=1490 WHERE id='owner-order'")
      expect(await (await h.request({ orderId: 'owner-order', eventId: 'first' })).json()).toMatchObject({ status: 'processed' })
      expect(await (await h.request({ action: 'renew', eventId: 'renew' }, 'subscription')).json()).toMatchObject({ status: 'processed' })
      expect(await (await h.request({ action: 'renew', eventId: 'renew' }, 'subscription')).json()).toMatchObject({ status: 'duplicate' })
      expect(await h.billing.balance('owner')).toBe(120)
      expect(await (await h.request({ action: 'past_due', occurredAt: '2035-01-02', eventId: 'new' }, 'subscription')).json()).toMatchObject({ subscription: { status: 'past_due' } })
      expect(await (await h.request({ action: 'recover', occurredAt: '2035-01-01', eventId: 'old' }, 'subscription')).json()).toMatchObject({ subscription: { status: 'past_due' } })
      expect((await h.request({ action: 'renew' }, 'subscription', 'other')).status).toBe(404)
      await h.database.execute("UPDATE subscriptions SET provider='dodo' WHERE user_id='owner'")
      expect((await h.request({ action: 'renew' }, 'subscription')).status).toBe(404)
    } finally { await h.close() }
  })

  it('真实原生写入约束错误返回500并保留原对象与堆栈，整笔账务回滚', async () => {
    const h = await setup(backend)
    try {
      if (h.d1) await h.database.execute("CREATE TRIGGER reject_payment BEFORE UPDATE ON orders WHEN NEW.status='paid' BEGIN SELECT RAISE(ABORT,'mock_native_failure'); END")
      else await h.database.execute("ALTER TABLE orders ADD CONSTRAINT mock_native_failure CHECK(status <> 'paid')")
      expect((await h.request({ orderId: 'owner-order', eventId: 'fault' })).status).toBe(500)
      expect(h.original()).toBeInstanceOf(Error)
      expect(h.caught()).toBe(h.original())
      expect((h.caught() as Error).stack).toBe((h.original() as Error).stack)
      expect(await h.billing.balance('owner')).toBe(0)
      expect((await h.billing.findOrder('owner-order', 'owner'))?.status).toBe('pending')
      expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
      expect(await h.database.query('SELECT * FROM credit_grants')).toEqual([])
    } finally { await h.close() }
  })
})

// 环境门禁在处理器第一行执行，不因显式注入或缺少数据库而失效。
it.each(['production', 'staging'])('%s 注入能力也不能绕过开发门禁', async APP_ENV => {
  const routes = createMockPaymentRoutes<AppContext>(new Proxy({} as MockPaymentRouteDependencies, { get() { throw new Error('Gate accessed dependencies') } }), { production: true, trustedClientIp: () => null })
  routes.onError((error, c) => c.json({ error: error instanceof ApiError ? error.code : 'internal_error' }, 404))
  for (const endpoint of ['complete', 'subscription']) {
    const response = await routes.request(`${ORIGIN}/api/mock-payments/${endpoint}`, { method: 'POST', body: 'invalid' }, { APP_ENV } as Env)
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'not_found' })
  }
})

// 策略只来自可信宿主；伪造CF头不改可信地址，代理与非回环地址明确拒绝。
const nativePolicies: { url: string; clientIp: string | null; headers: Record<string, string>; status: number }[] = [
  { url: ORIGIN, clientIp: '203.0.113.1', headers: {}, status: 404 },
  { url: 'https://remote.example', clientIp: null, headers: {}, status: 404 },
  { url: ORIGIN, clientIp: null, headers: { 'x-forwarded-for': '127.0.0.1' }, status: 404 },
  { url: ORIGIN, clientIp: null, headers: { forwarded: 'for=127.0.0.1' }, status: 404 },
  { url: ORIGIN, clientIp: '127.0.0.1', headers: { 'cf-connecting-ip': '203.0.113.1' }, status: 401 },
]
it.each(nativePolicies)('native开发门禁不读取Env或不可信CF头：$status', async ({ url, clientIp, headers, status }) => {
  const routes = createMockPaymentRoutes<AppContext>(new Proxy({} as MockPaymentRouteDependencies, {
    get() { throw new Error('Gate accessed business capabilities') },
  }), { production: false, trustedClientIp: () => clientIp })
  routes.onError((error, c) => c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
    (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode))
  for (const endpoint of ['complete', 'subscription']) {
    const response = await routes.request(`${url}/api/mock-payments/${endpoint}`, { method: 'POST', body: 'invalid', headers })
    expect(response.status).toBe(status)
    expect(await response.json()).toEqual({ error: status === 404 ? 'not_found' : 'unauthorized' })
  }
})

it('同一router按Request读取可信连接地址，不能共享可变IP或信任CF头', async () => {
  const trusted = new WeakMap<Request, string | null>()
  const routes = createMockPaymentRoutes<AppContext>(new Proxy({} as MockPaymentRouteDependencies, {
    get() { throw new Error('Gate accessed business capabilities') },
  }), { production: false, trustedClientIp(request) {
    if (!trusted.has(request)) throw new Error('Missing trusted request metadata')
    return trusted.get(request) ?? null
  } })
  routes.onError((error, c) => c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
    (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode))
  const local = new Request(`${ORIGIN}/api/mock-payments/complete`, { method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.1' } })
  const remote = new Request(`${ORIGIN}/api/mock-payments/complete`, { method: 'POST', headers: { 'cf-connecting-ip': '127.0.0.1' } })
  trusted.set(local, '127.0.0.1'); trusted.set(remote, '203.0.113.1')
  // 同一时刻交给同一router；原Request是宿主可信元数据的键。
  const [allowed, denied] = await Promise.all([routes.fetch(local), routes.fetch(remote)])
  expect(allowed.status).toBe(401); expect(await allowed.json()).toEqual({ error: 'unauthorized' })
  expect(denied.status).toBe(404); expect(await denied.json()).toEqual({ error: 'not_found' })
})

/** 两个真实API连接共享随机namespace，不借Map证明Redis持久线索。 */
for (const backend of ['d1', 'postgres'] as const) it(`${backend} noEnv HTTP丢回调写真Redis，另连接查单真实入账与晚webhook唯一`, async () => {
  const url = integrationTargets(process.env).redisUrl
  const writer = createApiRedis(url), reader = createApiRedis(url), project = `mock-lookup:${randomUUID()}`
  const cache = createRedisCache(writer, project), remote = createRedisCache(reader, project)
  const foreign = createRedisCache(reader, project + ':other')
  let h: Awaited<ReturnType<typeof setup>> | undefined
  try {
    const lookup = createMockPaidLookup(cache), read = createMockPaidLookup(remote)
    h = await setup(backend, lookup)
    expect(await read.get('owner-order')).toBeNull()
    const response = await h.request({ orderId: 'owner-order', eventId: 'stored', deliver: false })
    expect(response.status).toBe(200); expect(await response.json()).toEqual({ status: 'stored', orderId: 'owner-order' })
    expect(await h.read({ userId: 'owner', orderId: 'owner-order', generationId: 'owner-generation' }))
      .toMatchObject({ balance: 0, ledger: 0, grants: 0, order: 'pending' })
    expect(await h.database.query('SELECT * FROM payment_events')).toEqual([])
    const cue = await read.get('owner-order')
    expect(cue).toMatchObject({ kind: 'paid', eventId: 'reconcile:mock_pay_owner-order', orderId: 'owner-order',
      providerPaymentId: 'mock_pay_owner-order', paidAmountCents: 100, paidCurrency: 'USD' })
    const rawKey = redisCachePrefix(project, 'cache') + Buffer.from(mockPaidKey('owner-order')).toString('base64url')
    const ttl = await reader.run(client => client.ttl(rawKey))
    expect(ttl).toBeGreaterThan(0); expect(ttl).toBeLessThanOrEqual(86400)
    expect(await foreign.get(mockPaidKey('owner-order'))).toBeNull()
    const native = { configuration: { APP_ENV: 'development', PAYMENT_PROVIDER: 'mock' }, mockPaidLookup: read }
    const order = (await h.billing.findOrder('owner-order', 'owner'))!
    const provider = getOrderProvider(native, order.provider)!
    expect(await provider.fetchPaidEvent!({ id: order.id, packageId: order.package_id, providerSessionId: order.provider_session_id })).toEqual({ event: cue, raw: cue })
    const deps = { payment: h.payment, providerFor: (id: string) => getOrderProvider(native, id),
      store: h.d1 ? createD1ReconcileStore(h.d1) : createPostgresReconcileStore(h.pool!) }
    expect(await reconcileOrder(deps, order)).toBe('processed')
    expect(await reconcileOrder(deps, order)).toBe('skipped')
    expect(cue).not.toBeNull()
    expect(await processPaymentEvent(h.payment, 'mock', { ...cue!, eventId: 'late-redis-webhook' }, '{}')).toMatchObject({ status: 'duplicate' })
    expect(await h.read({ userId: 'owner', orderId: 'owner-order', generationId: 'owner-generation' }))
      .toMatchObject({ balance: 10, ledger: 10, grants: 10, order: 'paid' })
    expect(await h.database.query("SELECT idempotency_key FROM credit_ledger WHERE reason='purchase'"))
      .toEqual([{ idempotency_key: 'order:owner-order' }])
    expect(await h.database.first("SELECT payload FROM payment_events WHERE event_id='reconcile:mock_pay_owner-order'"))
      .toEqual({ payload: JSON.stringify(cue) })
  } finally {
    try { await h?.close() } finally {
      try { await Promise.all([cache.clear(), foreign.clear()]) } finally { await Promise.all([writer.close(), reader.close()]) }
    }
  }
})

it('真实Redis特殊key/原JSON与GET WRONGTYPE原错保持，损坏JSON不是未付款', async () => {
  const redis = createApiRedis(integrationTargets(process.env).redisUrl), project = `mock-error:${randomUUID()}`
  const cache = createRedisCache(redis, project), orderId = "'_%中文😀"
  let original: unknown, originalStack: string | undefined
  const observed: ApiRedis = { close: () => redis.close(), async run(command) {
    try { return await redis.run(command) } catch (error) { original = error; originalStack = error instanceof Error ? error.stack : undefined; throw error }
  } }
  const lookup = createMockPaidLookup(createRedisCache(observed, project))
  try {
    await cache.put(mockPaidKey(orderId), ' {"kind":"paid","orderId":"original","nested":[2,1]}\n')
    expect(await lookup.get(orderId)).toEqual({ kind: 'paid', orderId: 'original', nested: [2, 1] })
    await cache.put(mockPaidKey('malformed'), '{broken')
    await expect(lookup.get('malformed')).rejects.toBeInstanceOf(SyntaxError)
    for (const raw of ['null', 'false', '[]', '{"kind":"failed"}']) {
      await cache.put(mockPaidKey('protocol'), raw)
      await expect(lookup.get('protocol')).rejects.toThrow('Invalid mock paid lookup')
    }
    const rawKey = redisCachePrefix(project, 'cache') + Buffer.from(mockPaidKey('wrongtype')).toString('base64url')
    await redis.run(client => client.rpush(rawKey, 'actual-list'))
    let failure: unknown
    try { await lookup.get('wrongtype') } catch (error) { failure = error }
    if (!(failure instanceof Error) || !(failure instanceof ReplyError)) throw new Error('Expected actual Redis ReplyError')
    expect(failure).toBe(original); expect(failure.stack).toBe(originalStack); expect(failure.message).toContain('WRONGTYPE')
    expect(await lookup.get('missing')).toBeNull()
  } finally { try { await cache.clear() } finally { await redis.close() } }
})
