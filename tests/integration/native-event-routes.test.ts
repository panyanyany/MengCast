import { createHmac, randomUUID } from 'node:crypto'
import { Queue } from 'bullmq'
import Redis from 'ioredis'
import { Hono } from 'hono'
import { expect, it } from 'vitest'
import { site } from '../../src/config/site'
import { integrationTargets } from '../../vitest.integration.config'
import { createBusinessHarness } from './business-harness'
import { createNativeServices } from '../../src/server/platform/native-services'
import { createNativeNotifications } from '../../src/server/platform/native-notifications'
import { createNativeEventRoutes } from '../../src/server/platform/native-event-routes'
import { createApiRedis } from '../../src/server/platform/redis-api'
import { createBullMqQueue } from '../../src/server/platform/bullmq-queue'
import { createPostgresCheckoutStore } from '../../src/server/platform/database/checkout-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { readSessionUser } from '../../src/server/accounts/session-request'
import { installHttpSecurity } from '../../src/server/http-application'
import { jobToken } from '../../src/server/media-signatures'
import type { AppContext } from '../../src/server/types'

const rawDodoKey = Buffer.from('native-event-local-key')
/** 实际PG/Redis/队列和现签名器；没有空fulfill/通知或测试专用生产端点。 */
async function setup() {
  const h = await createBusinessHarness('postgres'), project = `native-event-${randomUUID()}`
  const url = integrationTargets(process.env).redisUrl, redis = createApiRedis(url)
  const observer = new Redis(url, { maxRetriesPerRequest: null })
  const queue = new Queue('video', { connection: observer, prefix: project })
  const services = createNativeServices({ database: h.pool!, redis }, { project, payment: {
    APP_ENV: 'development', PAYMENT_PROVIDER: 'dodo' } })
  const signing = { SITE_URL: 'http://localhost', SESSION_SECRET: 'native-event-fixture-secret-00000000', APP_ENV: 'development' }
  const notifications = createNativeNotifications(h.pool!, { email: { siteUrl: signing.SITE_URL }, adminEmails: 'admin@example.com', chatWebhookUrl: undefined })
  const groups = createNativeEventRoutes({ pool: h.pool!, redis, queue: createBullMqQueue(redis, { queueName: 'video', prefix: project }) },
    services, notifications, { project, signing, turnstile: {},
      webhooks: { dodoWebhookSecret: `whsec_${rawDodoKey.toString('base64')}`, stripeWebhookSecret: undefined, stripeEnvironment: undefined }, limit: { count: 50, seconds: 60 }, trustedMetadata: () => ({ clientIp: '127.0.0.1' }) })
  const sessions = createPostgresSessionStore(h.pool!), app = new Hono<AppContext>()
  installHttpSecurity(app, { trustedOrigins: ['http://localhost'], readSession: request => readSessionUser(request, { sessions, cookieName: 'sid' }) })
  app.use('*', async (c, next) => { Object.defineProperty(c, 'env', { get() { throw new Error('native event must not read Env') } }); await next() })
  app.route('/', groups.contact); app.route('/api/webhooks', groups.webhooks)
  return { h, queue, signing, request: (path: string, body: string, headers: Record<string, string> = {}) => app.request(`http://localhost${path}`, {
    method: 'POST', headers: { origin: 'http://localhost', 'content-type': 'application/json', ...headers }, body }),
    async close() {
      try {
        await queue.obliterate({ force: true }); await services.cache.clear()
        await redis.run(async client => { const keys = await client.keys(`rate:${encodeURIComponent(project)}:*`); if (keys.length) await client.del(...keys) })
      } finally { try { await queue.close(); observer.disconnect(); await redis.close() } finally { await h.close() } }
    },
  }
}

it('真实联系留言与管理员发件箱；举报持久化及其通知不读取Env', async () => {
  const f = await setup()
  try {
    const contact = await f.request('/api/contact', JSON.stringify({ email: 'visitor@example.com', topic: 'general', message: '实际留言内容足够十个字符' }))
    expect(contact.status).toBe(201)
    expect(await f.h.database.query('SELECT email,topic,message FROM contact_messages')).toEqual([{ email: 'visitor@example.com', topic: 'general', message: '实际留言内容足够十个字符' }])
    const report = await f.request('/api/takedowns', JSON.stringify({ name: 'reporter', email: 'reporter@example.com',
      contentRef: 'https://site.example/video', reason: 'copyright', details: '真实举报说明', isDepicted: false, attest: true, locale: 'en' }))
    expect(report.status).toBe(201)
    expect(await f.h.database.query('SELECT reporter_email,reason,status FROM takedown_requests')).toEqual([{ reporter_email: 'reporter@example.com', reason: 'copyright', status: 'open' }])
    const outbox = await f.h.database.query<{ to_email: string; status: string }>('SELECT to_email,status FROM email_outbox')
    expect(outbox.filter(row => row.to_email === 'admin@example.com').length).toBe(2)
    expect(outbox.every(row => row.status === 'skipped')).toBe(true)
  } finally { await f.close() }
})

it('Dodo真实验签与全原生付款幂等三账', async () => {
  const f = await setup()
  try {
    const pack = site.packages[0], now = new Date().toISOString()
    await f.h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('owner','owner@example.com',$1)", [now])
    await createPostgresCheckoutStore(f.h.pool!).createPending({ id: 'order', userId: 'owner', provider: 'dodo', packageId: pack.id,
      credits: pack.credits, amountCents: pack.priceCents, currency: pack.currency, source: null, medium: null, campaign: null,
      country: null, device: null, attribution: null, now })
    const raw = JSON.stringify({ type: 'payment.succeeded', data: { payment_id: 'pay_event', total_amount: pack.priceCents,
      currency: pack.currency, metadata: { orderId: 'order', site: site.domain } } })
    expect((await f.request('/api/webhooks/dodo', raw)).status).toBe(401)
    expect(await f.h.database.query('SELECT * FROM credit_ledger')).toEqual([])
    const timestamp = String(Math.floor(Date.now() / 1000)), id = 'event'
    const headers = { 'webhook-id': id, 'webhook-timestamp': timestamp,
      'webhook-signature': `v1,${createHmac('sha256', rawDodoKey).update(`${id}.${timestamp}.${raw}`).digest('base64')}` }
    for (let replay = 0; replay < 2; replay++) expect((await f.request('/api/webhooks/dodo', raw, headers)).status).toBe(200)
    expect(await f.h.database.query('SELECT credits FROM users')).toEqual([{ credits: pack.credits }])
    expect(await f.h.database.query('SELECT delta,idempotency_key FROM credit_ledger')).toEqual([{ delta: pack.credits, idempotency_key: 'order:order' }])
    expect(await f.h.database.query('SELECT remaining FROM credit_grants')).toEqual([{ remaining: pack.credits }])
    expect(await f.h.database.query('SELECT dedupe_key,status FROM email_outbox')).toEqual([{ dedupe_key: 'order_paid:order', status: 'skipped' }])
  } finally { await f.close() }
})

it('三个视频回调真实token门禁及BullMQ轮询，不伪造来源任务或成片', async () => {
  const f = await setup()
  try {
    for (const provider of ['fal', 'yir', 'nanoapi']) {
      expect((await f.request(`/api/webhooks/${provider}?gen=task&token=bad`, '{}')).status).toBe(401)
      const token = await jobToken(f.signing, 'task')
      expect((await f.request(`/api/webhooks/${provider}?gen=task&token=${encodeURIComponent(token)}`, '{}')).status).toBe(200)
    }
    expect((await f.queue.getJobs(['waiting'])).map(job => job.data)).toEqual(Array.from({ length: 3 }, () => ({ kind: 'poll', generationId: 'task' })))
    expect(await f.h.database.query('SELECT * FROM generations')).toEqual([])
  } finally { await f.close() }
})
