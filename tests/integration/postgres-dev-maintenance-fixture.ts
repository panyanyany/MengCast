import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { integrationTargets } from '../../vitest.integration.config'
import { setupInitialSubmission } from './submission-initial-contract'
import { createAccountS3Fixture } from './native-account-s3-fixture'
import { backupConnection } from './postgres-restore-harness'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { createApiRedis } from '../../src/server/platform/redis-api'
import { createNativeServices } from '../../src/server/platform/native-services'
import { createPostgresDevMaintenance } from '../../src/server/platform/postgres-dev-maintenance'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { readSessionUser } from '../../src/server/accounts/session-request'
import { createDevMaintenanceRoutes } from '../../src/server/routes/dev-maintenance'

import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'

export const clock = Date.parse('2035-06-02T12:00:00.000Z')
/** 真实PG准入/会话/Redis/S3SDK；全十动作真实依赖，不将其它动作改为outside成功占位。 */
export async function setupDevMaintenance() {
  const h = await setupInitialSubmission('postgres',false)
  const redis = createApiRedis(integrationTargets(process.env).redisUrl), project = `dev:${randomUUID()}`
  let s3: Awaited<ReturnType<typeof createAccountS3Fixture>> | undefined
  let services: ReturnType<typeof createNativeServices> | undefined
  try {
    s3 = await createAccountS3Fixture()
    const sdk = s3, bytes = new TextEncoder().encode('actual template')
    await sdk.storage.put('templates/source.mp4',new Response(bytes).body!,'video/mp4')
    await sdk.storage.put('uploads/owner/expired',new Response('old').body!,'image/png')
    await h.database.execute(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,write_state,created_at)
      VALUES ('expired','owner','uploads/owner/expired','image/png',3,'ready','2035-05-01T00:00:00.000Z')`)
    await h.database.execute(`UPDATE generations SET provider='mock',status='processing',attempts=1,provider_request_id='mock_other',
      provider_meta='{"mockOutcome":"hang","readyAt":0,"sourceKey":"templates/source.mp4"}' WHERE id='other-generation'`)
    await postPostgresLedger(h.pool!,{ userId: 'owner',delta: 3,reason: 'purchase',idempotencyKey: 'expires',expiresAt: '2035-06-03T00:00:00.000Z' })
    // 首月历史只作补发资格；下一个月账务必须由真实grantDueSubscriptions提交。
    await h.database.execute(`INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,status,subscription_id,created_at,updated_at)
      VALUES ('annual','owner','mock','yearly',10,100,'USD','paid',NULL,'2035-05-01','2035-05-01'),
      ('lookup','owner','mock','starter',10,100,'USD','pending',NULL,'2035-06-02T11:40:00.000Z','2035-06-02T11:40:00.000Z')`)
    await h.database.execute(`INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,credits_per_month,amount_cents,currency,status,
      current_order_id,current_period_start,current_period_end,grants_done,next_grant_at,created_at,updated_at)
      VALUES ('sub','owner','mock','remote','starter','year',10,100,'USD','active','annual','2035-05-01T00:00:00.000Z',
      '2036-05-01T00:00:00.000Z',1,'2035-06-01T00:00:00.000Z','2035-05-01','2035-05-01')`)
    await h.database.execute("UPDATE orders SET subscription_id='sub' WHERE id='annual'")
    await h.database.execute(`INSERT INTO takedown_requests(id,reporter_name,reporter_email,content_ref,reason,generation_id,due_at,created_at)
      VALUES ('report','Reporter','reporter@example.test','ref','other',NULL,'2035-06-02T12:00:00.000Z','2035-06-02')`)
    services = createNativeServices({ database: h.pool!,redis },{ project,payment: { APP_ENV: 'development',PAYMENT_PROVIDER: 'mock' } })
    const native = services
    await h.database.execute("UPDATE orders SET provider_session_id='lookup-session' WHERE id='lookup'")
    await native.payment.mockPaidLookup.save('lookup',{ kind: 'paid',eventId: 'lookup-paid',eventType: 'paid',orderId: 'lookup',
      providerOrderId: null,providerPaymentId: 'remote-paid',paidAmount: '1',paidAmountCents: 100,paidCurrency: 'USD' })
    const sessions = createPostgresSessionStore(h.pool!)
    for (const id of ['owner','other']) await sessions.create({ id: await sha256Hex(id),userId: id,expiresAt: '2099',createdAt: '2035',ip: null,userAgent: null })
    const deps = createPostgresDevMaintenance({ pool: h.pool!,redis,storage: sdk.storage,
      queue: { async enqueue() { throw new Error('Immediate mock finish must not substitute queue transport') } } },native,{
      project,email: { siteUrl: 'http://localhost' },adminEmails: 'admin@example.test',chatWebhookUrl: undefined,
      video: { APP_ENV: 'development',VIDEO_PROVIDER: 'mock' },dump: { connection: backupConnection(),schema: h.schema! } })
    const ips = new WeakMap<Request,string | null>(), host = new Hono<AppContext>()
    let caught: unknown
    host.onError((error,c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
      (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
    host.use('*',async (c,next) => { c.set('user',await readSessionUser(c.req.raw,{ sessions,cookieName: 'sid' }))
      Object.defineProperty(c,'env',{ get() { throw new Error('No native Env') } }); await next() })
    host.route('/',createDevMaintenanceRoutes<AppContext>(deps,{ production: false,trustedClientIp: request => ips.get(request) ?? null }))
    return { h,s3: sdk,deps,bytes,redis,services: native,project,caught: () => caught,
      request(path: string,body?: unknown,user = 'owner',ip: string | null = '127.0.0.1') {
        const request = new Request('http://localhost'+path,{ method: body === undefined ? 'GET' : 'POST',
          headers: { cookie: `sid=${user}`,'content-type': 'application/json','cf-connecting-ip': '127.0.0.1' },
          body: body === undefined ? undefined : JSON.stringify(body) }); ips.set(request,ip); return Promise.resolve(host.request(request))
      },
      async snapshot(): Promise<Record<string,Record<string,unknown>[]>> { return { ...await recoveryStoreSnapshot(h),
        generation_submissions: await h.database.query('SELECT * FROM generation_submissions ORDER BY generation_id,stage'),
        generation_scene_files: await h.database.query('SELECT * FROM generation_scene_files ORDER BY generation_id') } },
      async close() { try { await native.cache.clear() } finally { try { await sdk.close() } finally { try { await redis.close() } finally { await h.close() } } } } }
  } catch (error) {
    try { try { await services?.cache.clear() } finally { try { await s3?.close() } finally { try { await redis.close() } finally { await h.close() } } } }
    catch (cleanupError) { throw new AggregateError([error,cleanupError],'Dev maintenance fixture failed',{ cause: cleanupError }) }
    throw error
  }
}
