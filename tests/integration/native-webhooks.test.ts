import { createHmac } from 'node:crypto'
import { Hono } from 'hono'
import { afterEach, expect, it, vi } from 'vitest'
import { site } from '../../src/config/site'
import { processPaymentEvent } from '../../src/server/orders'
import { STRIPE_API_VERSION } from '../../src/server/payments/stripe'
import { WebhookVerificationError } from '../../src/server/payments/types'
import { createD1CheckoutStore, createPostgresCheckoutStore } from '../../src/server/platform/database/checkout-store'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { createWebhookRoutes, type WebhookRouteDependencies } from '../../src/server/routes/webhooks'
import type { AppContext } from '../../src/server/types'
import { ApiError } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const secret = 'native_webhook_secret', rawDodoKey = Buffer.from('native-dodo-test-key')
const pack = site.packages[0]!
const seed = { userId: 'owner', orderId: 'order', generationId: 'unused' }
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

/** 无 Env 的单一 Hono 宿主，账务只走真实原生持久化与 processPaymentEvent。 */
async function setup(backend: BusinessBackend, provider: 'dodo' | 'stripe' = 'dodo') {
  const h = await createBusinessHarness(backend)
  try {
    await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('owner','owner@example.com','2026-01-01')")
    const checkout = h.d1 ? createD1CheckoutStore(h.d1) : createPostgresCheckoutStore(h.pool!)
    await checkout.createPending({ id: seed.orderId, userId: seed.userId, provider, packageId: pack.id,
      credits: pack.credits, amountCents: pack.priceCents, currency: pack.currency,
      source: null, medium: null, campaign: null, country: null, device: null, attribution: null, now: new Date().toISOString() })
    const payment = { store: createPaymentStore(h.d1 ? { backend: 'd1', database: h.d1 } : { backend: 'postgres', pool: h.pool! }),
      siteDomain: site.domain, expectedProductId: () => null, referralCredits: async () => 0, notifyPaid: async () => {} }
    const enqueuePoll = vi.fn<WebhookRouteDependencies['enqueuePoll']>(async () => {})
    const dependencies: WebhookRouteDependencies = {
      fulfill: (p, event, raw) => processPaymentEvent(payment, p, event, raw),
      waffoEnvironment: 'test', dodoWebhookSecret: `whsec_${rawDodoKey.toString('base64')}`,
      stripeWebhookSecret: secret, stripeEnvironment: 'test', stripeApi: { STRIPE_SECRET_KEY: 'sk_test_native' },
      expectedJobToken: async id => `trusted:${id}`, enqueuePoll,
    }
    let caught: Error | undefined
    const host = new Hono<AppContext>()
    host.onError((error, c) => {
      caught = error
      if (error instanceof WebhookVerificationError) return c.json({ error: 'invalid_webhook' }, 401)
      if (error instanceof ApiError && error.status === 502) return c.json({ error: error.code }, 502)
      return c.json({ error: 'internal_error' }, 500)
    })
    host.route('/api/webhooks', createWebhookRoutes<AppContext>(dependencies))
    const request = (path: string, body = '{}', headers: Record<string, string> = {}) =>
      host.request(`http://native.local/api/webhooks/${path}`, { method: 'POST', body, headers })
    const snapshot = async (): Promise<Record<string, Record<string, unknown>[]>> => {
      const result: Record<string, Record<string, unknown>[]> = {}
      for (const table of ['users', 'orders', 'payment_events', 'credit_ledger', 'credit_grants', 'generations']) {
        result[table] = await h.database.query<Record<string, unknown>>(`SELECT * FROM ${table}`)
      }
      return result
    }
    return { ...h, request, enqueuePoll, snapshot, caught: () => caught }
  } catch (error) {
    await h.close()
    throw error
  }
}

/** 标准协议真实签名，签名覆盖原始 body 字节。 */
function dodo(raw: string, id = 'event', age = 0) {
  const timestamp = String(Math.floor(Date.now() / 1000) - age)
  return { 'webhook-id': id, 'webhook-timestamp': timestamp,
    'webhook-signature': `v1,${createHmac('sha256', rawDodoKey).update(`${id}.${timestamp}.${raw}`).digest('base64')}` }
}
function stripe(raw: string, age = 0) {
  const timestamp = String(Math.floor(Date.now() / 1000) - age)
  return { 'stripe-signature': `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.${raw}`).digest('hex')}` }
}
const stripeObject = () => ({ id: 'cs_native', mode: 'payment', payment_status: 'paid',
  amount_total: pack.priceCents, currency: pack.currency.toLowerCase(), payment_intent: 'pi_native', metadata: { orderId: seed.orderId, site: site.domain } })
const stripeBody = () => JSON.stringify({ id: 'evt_native', type: 'checkout.session.completed', livemode: false, data: { object: stripeObject() } })

for (const backend of ['d1', 'postgres'] as const) {
  it(`native ${backend}: Dodo真实验签入账、重放和不同事件同订单三账幂等`, async () => {
    const h = await setup(backend)
    try {
      const raw = JSON.stringify({ type: 'payment.succeeded', data: { payment_id: 'pay_native', total_amount: pack.priceCents,
        currency: pack.currency, metadata: { orderId: seed.orderId, site: site.domain } } })
      const before = await h.snapshot()
      for (const headers of [{}, dodo(raw, 'old', 301), { ...dodo(raw), 'webhook-signature': 'v1,invalid' }]) {
        expect((await h.request('dodo', raw, headers)).status).toBe(401)
        expect(await h.snapshot()).toEqual(before)
      }
      expect(await (await h.request('dodo', raw, dodo(raw))).json()).toMatchObject({ received: true, status: 'processed' })
      expect(await (await h.request('dodo', raw, dodo(raw))).json()).toMatchObject({ status: 'duplicate' })
      expect((await h.request('dodo', raw, dodo(raw, 'another'))).status).toBe(200)
      expect(await h.read(seed)).toMatchObject({ balance: pack.credits, ledger: pack.credits, grants: pack.credits, order: 'paid' })
      expect(await h.database.query('SELECT * FROM credit_ledger')).toHaveLength(1)
      expect(await h.database.query('SELECT * FROM credit_grants')).toHaveLength(1)
      const recorded = await h.database.query<{ payload: string }>("SELECT payload FROM payment_events WHERE event_id='event'")
      expect(recorded).toEqual([{ payload: raw }])
    } finally { await h.close() }
  }, 30000)

  it(`native ${backend}: Stripe真实签名、固定版本扩展、三账及重复事件`, async () => {
    const h = await setup(backend, 'stripe')
    try {
      const raw = stripeBody(), before = await h.snapshot()
      for (const headers of [{}, stripe(raw, 301), stripe(raw.replace('false', 'true'))]) {
        expect((await h.request('stripe', raw, headers)).status).toBe(401)
        expect(await h.snapshot()).toEqual(before)
      }
      const live = raw.replace('false', 'true')
      expect((await h.request('stripe', live, stripe(live))).status).toBe(401)
      expect(await h.snapshot()).toEqual(before)
      const transport = vi.fn<typeof fetch>(async (input, init) => {
        expect(String(input)).toBe('https://api.stripe.com/v1/checkout/sessions/cs_native?expand%5B0%5D=line_items')
        const headers = new Headers(init?.headers)
        expect(headers.get('Stripe-Version')).toBe(STRIPE_API_VERSION)
        expect(headers.has('Authorization')).toBe(true)
        return Response.json(stripeObject())
      })
      vi.stubGlobal('fetch', transport)
      expect(await (await h.request('stripe', raw, stripe(raw))).json()).toMatchObject({ status: 'processed' })
      expect(await (await h.request('stripe', raw, stripe(raw))).json()).toMatchObject({ status: 'duplicate' })
      expect(transport).toHaveBeenCalledTimes(2)
      expect(await h.read(seed)).toMatchObject({ balance: pack.credits, ledger: pack.credits, grants: pack.credits, order: 'paid' })
      expect(await h.database.query('SELECT * FROM credit_ledger')).toHaveLength(1)
    } finally { await h.close() }
  }, 30000)

  it(`native ${backend}: Stripe扩展失败保持原异常与堆栈，502可重试且零入账`, async () => {
    const h = await setup(backend, 'stripe')
    try {
      const raw = stripeBody(), before = await h.snapshot(), failure = new Error('native transport failed')
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => { throw failure }))
      expect((await h.request('stripe', raw, stripe(raw))).status).toBe(500)
      expect(h.caught()).toBe(failure)
      expect(h.caught()?.stack).toBe(failure.stack)
      expect(await h.snapshot()).toEqual(before)
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ error: { code: 'temporary', message: 'unavailable' } }, { status: 503 })))
      expect((await h.request('stripe', raw, stripe(raw))).status).toBe(502)
      expect(h.caught()).toBeInstanceOf(ApiError)
      expect(h.caught()?.stack).toContain('stripe')
      expect(await h.snapshot()).toEqual(before)
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response(null, { status: 404 })))
      expect(await (await h.request('stripe', raw, stripe(raw))).json()).toMatchObject({ status: 'processed' })
    } finally { await h.close() }
  }, 30000)

  it(`native ${backend}: Waffo坏签名零写，视频回调仅唤醒且入队原错可重试`, async () => {
    const h = await setup(backend)
    try {
      const before = await h.snapshot()
      expect((await h.request('waffo')).status).toBe(401)
      expect((await h.request('waffo', '{}', { 'x-waffo-signature': 'malformed' })).status).toBe(401)
      for (const provider of ['fal', 'yir', 'nanoapi']) {
        expect((await h.request(`${provider}?token=trusted:gen`)).status).toBe(401)
        expect((await h.request(`${provider}?gen=gen&token=wrong`)).status).toBe(401)
        expect(h.enqueuePoll).not.toHaveBeenCalled()
      }
      for (const provider of ['fal', 'yir', 'nanoapi']) {
        expect((await h.request(`${provider}?gen=gen&token=trusted:gen`, '{"status":"succeeded"}')).status).toBe(200)
      }
      expect(h.enqueuePoll.mock.calls).toEqual([['gen'], ['gen'], ['gen']])
      const failure = new Error('queue unavailable')
      h.enqueuePoll.mockRejectedValueOnce(failure)
      expect((await h.request('fal?gen=gen&token=trusted:gen')).status).toBe(500)
      expect(h.caught()).toBe(failure)
      expect(h.caught()?.stack).toBe(failure.stack)
      expect((await h.request('fal?gen=gen&token=trusted:gen')).status).toBe(200)
      expect(await h.snapshot()).toEqual(before)
    } finally { await h.close() }
  }, 30000)
}
