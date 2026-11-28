import { randomUUID } from 'node:crypto'
import { Queue } from 'bullmq'
import Redis from 'ioredis'
import { Hono } from 'hono'
import { expect, it } from 'vitest'
import { site } from '../../src/config/site'
import { integrationTargets } from '../../vitest.integration.config'
import { createBusinessHarness } from './business-harness'
import { createAccountS3Fixture } from './native-account-s3-fixture'
import { createNativeServices } from '../../src/server/platform/native-services'
import { createNativeNotifications } from '../../src/server/platform/native-notifications'
import { createNativeMediaRoutes } from '../../src/server/platform/native-media-routes'
import { createApiRedis } from '../../src/server/platform/redis-api'
import { createBullMqQueue } from '../../src/server/platform/bullmq-queue'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { readSessionUser } from '../../src/server/accounts/session-request'
import { installHttpSecurity } from '../../src/server/http-application'
import { signedUploadUrl } from '../../src/server/media-signatures'
import { nowIso, sha256Hex } from '../../src/server/util'
import type { AppContext } from '../../src/server/types'

/** 真实PG/Redis/BullMQ与本机S3 SDK协议；API不启动消费者或伪造成片完成。 */
async function setup() {
  const h = await createBusinessHarness('postgres')
  const url = integrationTargets(process.env).redisUrl, project = `native-media-${randomUUID()}`
  const redis = createApiRedis(url), queueRedis = createApiRedis(url)
  const observer = new Redis(url, { maxRetriesPerRequest: null })
  const queueOptions = { queueName: 'video', prefix: project }
  const queue = new Queue(queueOptions.queueName, { connection: observer, prefix: project })
  const services = createNativeServices({ database: h.pool!, redis }, { project, payment: {} })
  let s3: Awaited<ReturnType<typeof createAccountS3Fixture>> | undefined
  const signing = { SITE_URL: 'http://localhost', SESSION_SECRET: 'native-media-fixture-secret-00000000', APP_ENV: 'development' }
  try {
    s3 = await createAccountS3Fixture()
    await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('owner','owner@example.com','2026'),('other','other@example.com','2026')")
    await postPostgresLedger(h.pool!, { userId: 'owner', delta: 100, reason: 'purchase', idempotencyKey: 'native:grant' })
    const sessions = createPostgresSessionStore(h.pool!)
    for (const id of ['owner', 'other']) await sessions.create({ id: await sha256Hex(id), userId: id, expiresAt: '2099', createdAt: nowIso(), userAgent: null, ip: null })
    const groups = createNativeMediaRoutes({ pool: h.pool!, redis, storage: s3.storage,
      queue: createBullMqQueue(queueRedis, queueOptions) }, services,
    createNativeNotifications(h.pool!, { email: { siteUrl: signing.SITE_URL }, adminEmails: '', chatWebhookUrl: undefined }), {
      trustedClientIp: () => null, project, signing, video: { APP_ENV: 'development', VIDEO_PROVIDER: 'mock', SITE_URL: signing.SITE_URL },
      moderation: { APP_ENV: 'development', MODERATION_PROVIDER: 'mock' },
      uploadLimit: { count: 50, seconds: 60 }, generationLimit: { count: 50, seconds: 60 },
    })
    const app = new Hono<AppContext>()
    installHttpSecurity(app, { trustedOrigins: ['http://localhost'], readSession: request => readSessionUser(request, { sessions, cookieName: 'sid' }) })
    app.use('*', async (c, next) => { Object.defineProperty(c, 'env', { get() { throw new Error('native media must not read Env') } }); await next() })
    for (const router of Object.values(groups)) app.route('/', router)
    const request = (path: string, options: { body?: unknown; form?: FormData; method?: string; user?: string; headers?: Record<string, string> } = {}) => {
      const headers = { origin: 'http://localhost', cookie: `sid=${options.user ?? 'owner'}`, ...options.headers }
      return app.request(new Request(new URL(path, signing.SITE_URL), { method: options.method ?? (options.body !== undefined || options.form ? 'POST' : 'GET'),
        headers: options.form ? headers : { 'content-type': 'application/json', ...headers },
        body: options.form ?? (options.body === undefined ? undefined : JSON.stringify(options.body)) }))
    }
    const upload = async (reject = false) => {
      const form = new FormData()
      form.set('file', new File([new Uint8Array([137,80,78,71,13,10,26,10,1])], 'photo.png', { type: 'image/png' }))
      if (reject) form.set('mockOutcome', 'reject')
      return request('/api/uploads', { form, headers: { 'content-length': '512' } })
    }
    return { h, s3, queue, queueRedis, request, upload, signing, async close() {
      try {
        await queue.obliterate({ force: true }); await services.cache.clear()
        await redis.run(async client => { const keys = await client.keys(`rate:${encodeURIComponent(project)}:*`); if (keys.length) await client.del(...keys) })
      } finally { try { await queue.close(); observer.disconnect(); await s3!.close() }
        finally { try { await Promise.all([redis.close(), queueRedis.close()]) } finally { await h.close() } } }
    } }
  } catch (error) {
    try { await queue.close(); observer.disconnect(); await s3?.close() }
    finally { try { await Promise.all([redis.close(), queueRedis.close()]) } finally { await h.close() } }
    throw error
  }
}

it('真实审核拒绝零写；上传ready后创建原子扣费并实际BullMQ仅投提交消息', async () => {
  const f = await setup()
  try {
    expect((await f.upload(true)).status).toBe(422)
    expect(f.s3.objects.size).toBe(0)
    expect(await f.h.database.query('SELECT * FROM uploads')).toEqual([])
    const uploaded = await f.upload()
    expect(uploaded.status).toBe(201)
    const { upload } = await uploaded.json() as { upload: { id: string } }
    expect(await f.h.database.query('SELECT write_state FROM uploads WHERE id=$1', [upload.id])).toEqual([{ write_state: 'ready' }])
    const created = await f.request('/api/generations', { body: { consent: true, uploadId: upload.id, durationId: site.durations[0].id, locale: 'en' } })
    expect(created.status).toBe(201)
    const [row] = await f.h.database.query<{ id: string }>('SELECT id FROM generations')
    const jobs = await f.queue.getJobs(['waiting'])
    expect(jobs.map(job => job.data)).toEqual([{ kind: 'submit', generationId: row.id }])
    const cost = site.durations[0].credits
    expect(await f.h.database.query('SELECT credits FROM users WHERE id=$1', ['owner'])).toEqual([{ credits: 100 - cost }])
    expect(await f.h.database.query("SELECT delta,idempotency_key FROM credit_ledger WHERE reason='generation'")).toEqual([{ delta: -cost, idempotency_key: `generation:${row.id}` }])
    expect((await f.request(`/api/generations/${row.id}`, { user: 'other' })).status).toBe(404)
    const signed = await signedUploadUrl(f.signing, upload.id)
    expect((await f.request(signed)).status).toBe(200)
    expect((await f.request(`/media/uploads/${upload.id}`)).status).toBe(403)
  } finally { await f.close() }
})

it('真实生产者连接关闭时扣费后唯一原路退款，错误不伪装生成成功', async () => {
  const f = await setup()
  try {
    const uploaded = await f.upload(); expect(uploaded.status).toBe(201)
    const { upload } = await uploaded.json() as { upload: { id: string } }
    await f.queueRedis.close()
    const created = await f.request('/api/generations', { body: { consent: true, uploadId: upload.id, durationId: site.durations[0].id } })
    expect(created.status).toBe(503)
    const [generation] = await f.h.database.query<{ id: string; status: string; refunded: number }>('SELECT id,status,refunded FROM generations')
    expect(generation).toMatchObject({ status: 'failed', refunded: 1 })
    expect(await f.h.database.query('SELECT credits FROM users WHERE id=$1', ['owner'])).toEqual([{ credits: 100 }])
    const rows = await f.h.database.query<{ delta: number; idempotency_key: string }>('SELECT delta,idempotency_key FROM credit_ledger ORDER BY delta')
    expect(rows.filter(row => row.idempotency_key === `generation_refund:${generation.id}`)).toEqual([{ delta: site.durations[0].credits, idempotency_key: `generation_refund:${generation.id}` }])
    expect(rows.reduce((sum, row) => sum + row.delta, 0)).toBe(100)
    expect(await f.h.database.query('SELECT SUM(remaining)::int AS balance FROM credit_grants')).toEqual([{ balance: 100 }])
    expect(await f.queue.getJobs(['waiting', 'delayed'])).toEqual([])
  } finally { await f.close() }
})

it('可信历史成片实际S3 Range/分享启停及下架读取门禁，未伪造成片执行成功', async () => {
  const f = await setup()
  try {
    const uploaded = await f.upload(); expect(uploaded.status).toBe(201)
    const { upload } = await uploaded.json() as { upload: { id: string } }, key = 'outputs/owner/history.mp4', now = nowIso()
    await f.s3.storage.put(key, new Blob(['video']).stream(), 'video/mp4')
    // 单独可信历史夹具用于读取/分享协议；不作为provider提交/完成或退款结果证据。
    await f.h.database.execute(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,
      upload_id,provider,status,output_r2_key,completed_at,created_at,updated_at)
      VALUES ('history','owner','default','short',5,0,$1,'mock','succeeded',$2,$3,$3,$3)`, [upload.id, key, now])
    const range = await f.request('/api/generations/history/video', { headers: { range: 'bytes=1-2' } })
    expect(range.status).toBe(206); expect(await range.text()).toBe('id')
    const shared = await f.request('/api/generations/history/share', { method: 'POST', headers: { 'content-length': '0' } })
    expect(shared.status).toBe(200)
    const { shareId } = await shared.json() as { shareId: string }
    expect((await f.request(`/api/shares/${shareId}`, { user: '' })).status).toBe(200)
    expect((await f.request(`/media/shares/${shareId}/video`, { user: '' })).status).toBe(200)
    expect((await f.request('/api/generations/history/share', { method: 'DELETE' })).status).toBe(200)
    const stopped = await f.request(`/api/shares/${shareId}`, { user: '' })
    expect(stopped.status).toBe(200)
    expect(await stopped.json()).toEqual({ share: { state: 'missing' } })
    expect((await f.request(`/media/shares/${shareId}/video`, { user: '' })).status).toBe(404)
    expect(await f.h.database.query("SELECT share_id FROM generations WHERE id='history'")).toEqual([{ share_id: null }])
    await f.h.database.execute("UPDATE generations SET removed_at=$1 WHERE id='history'", [now])
    expect((await f.request('/api/generations/history/video')).status).toBe(410)
  } finally { await f.close() }
})
