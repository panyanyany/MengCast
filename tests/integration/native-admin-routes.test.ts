import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { expect, it } from 'vitest'
import { integrationTargets } from '../../vitest.integration.config'
import { parseNativeConfiguration } from '../../src/runtime/native-config'
import { createNativeAdminRoutes } from '../../src/server/platform/native-admin-routes'
import { createNativeServices } from '../../src/server/platform/native-services'
import { createNativeNotifications } from '../../src/server/platform/native-notifications'
import { createApiRedis } from '../../src/server/platform/redis-api'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createPostgresSettingsSaveStore } from '../../src/server/platform/database/postgres-settings-save-store'
import { readSessionUser } from '../../src/server/accounts/session-request'
import { ApiError, sha256Hex } from '../../src/server/util'
import type { AppContext } from '../../src/server/types'
import { setupInitialSubmission } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { createAccountS3Fixture } from './native-account-s3-fixture'

/** 单一真实PG、Redis命名空间及SDK本机S3，所有HTTP使用同一实际会话。 */
async function setup() {
  const h = await setupInitialSubmission('postgres', false)
  const redis = createApiRedis(integrationTargets(process.env).redisUrl)
  let s3: Awaited<ReturnType<typeof createAccountS3Fixture>> | undefined
  let services: ReturnType<typeof createNativeServices> | undefined
  try {
    s3 = await createAccountS3Fixture()
    const configuration = parseNativeConfiguration({ DEPLOY_TARGET: 'vps', APP_ENV: 'development',
      SITE_URL: 'http://localhost:3000', API_URL: 'http://localhost:3001', DATABASE_URL: integrationTargets(process.env).databaseUrl,
      REDIS_URL: integrationTargets(process.env).redisUrl, R2_ENDPOINT: 'http://localhost:9000', R2_BUCKET_NAME: 'bucket',
      R2_ACCESS_KEY_ID: 'fixture', R2_SECRET_ACCESS_KEY: 'fixture', SESSION_SECRET: 'a'.repeat(64),
      PAYMENT_PROVIDER: 'mock', VIDEO_PROVIDER: 'mock', MODERATION_PROVIDER: 'none' },
    { project: `native-admin-${randomUUID()}`, listen: { host: '127.0.0.1', port: 3001 },
      limits: { auth: { count: 30, seconds: 60 }, upload: { count: 20, seconds: 60 }, generation: { count: 10, seconds: 60 }, diagnostics: { count: 30, seconds: 60 } } })
    services = createNativeServices({ database: h.pool!, redis }, configuration)
    const concrete = services, objects = s3
    const notifications = createNativeNotifications(h.pool!, configuration.notifications)
    await h.database.execute("INSERT INTO users(id,email,role,created_at) VALUES ('admin','admin@example.test','admin','2020')")
    const sessions = createPostgresSessionStore(h.pool!)
    for (const id of ['admin', 'owner']) await sessions.create({ id: await sha256Hex(id), userId: id,
      expiresAt: '2099', createdAt: '2026', userAgent: null, ip: null })
    const app = new Hono<AppContext>(); let caught: unknown
    app.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
      (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
    app.use('*', async (c, next) => {
      c.set('user', await readSessionUser(c.req.raw, { sessions, cookieName: 'sid', now: '2026-10-29T00:00:00.000Z' }))
      Object.defineProperty(c, 'env', { get() { throw new Error('Native complete admin must not read Env') } }); await next()
    })
    app.route('/', createNativeAdminRoutes({ pool: h.pool!, storage: s3.storage }, configuration, concrete, notifications))
    return { h, services: concrete, s3: objects, caught: () => caught,
      request(path: string, body?: unknown, user: string | null = 'admin') {
        const headers = new Headers(); if (user) headers.set('cookie', `sid=${user}`)
        if (body !== undefined) headers.set('content-type', 'application/json')
        return Promise.resolve(app.request(`http://localhost${path}`, { method: body === undefined ? 'GET' : 'POST', headers,
          body: body === undefined ? undefined : JSON.stringify(body) }))
      },
      async snapshot(): Promise<Record<string, Record<string, unknown>[]>> {
        return { ...await recoveryStoreSnapshot(h), contact_messages: await h.database.query<Record<string, unknown>>('SELECT * FROM contact_messages ORDER BY id'),
          generation_submissions: await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage'),
          generation_scene_files: await h.database.query<Record<string, unknown>>('SELECT * FROM generation_scene_files ORDER BY generation_id') }
      },
      async balance(expected: number) {
        const row = await h.database.first<{ credits: number; grants: string; ledger: string }>(`SELECT credits,
          (SELECT COALESCE(SUM(remaining),0) FROM credit_grants WHERE user_id='owner') AS grants,
          (SELECT COALESCE(SUM(delta),0) FROM credit_ledger WHERE user_id='owner') AS ledger FROM users WHERE id='owner'`)
        expect([row!.credits, Number(row!.grants), Number(row!.ledger)]).toEqual([expected, expected, expected])
      },
      async close() { try { await concrete.cache.clear() } finally { try { await redis.close() } finally { try { await objects.close() } finally { await h.close() } } } } }
  } catch (error) {
    try { try { await services?.cache.clear() } finally { try { await redis.close() } finally { try { await s3?.close() } finally { await h.close() } } } }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Native admin setup and cleanup failed', { cause: cleanupError }) }
    throw error
  }
}

it('完整路由挂载保真实鉴权和20表零写，缺邮件配置不冒可重试', async () => {
  const f = await setup()
  try {
    const before = await f.snapshot(); expect(Object.keys(before)).toHaveLength(20)
    for (const path of ['/users', '/orders', '/reports', '/referrals', '/generations', '/takedowns', '/messages', '/payment-events', '/audit', '/emails', '/redeem-codes', '/settings', '/stats']) {
      expect((await f.request(path, undefined, null)).status).toBe(401)
      expect((await f.request(path, undefined, 'owner')).status).toBe(403)
      expect((await f.request(path)).status).toBe(200)
    }
    expect((await f.request('/emails/not-created/retry', {})).status).toBe(409)
    expect(await f.snapshot()).toEqual(before)
  } finally { await f.close() }
})

it('完整财务动作补单、原路退款及生成失败只走真实账务与审计', async () => {
  const f = await setup()
  try {
    await f.h.database.execute(`INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,created_at,updated_at)
      VALUES ('manual','owner','mock','starter',5,100,'USD','2026','2026')`)
    expect((await f.request('/orders/manual/mark-paid', { note: 'verified offline payment' })).status).toBe(200)
    await f.balance(15)
    expect((await f.request('/orders/manual/mark-paid', { note: 'duplicate' })).status).toBe(409)
    expect(await f.h.database.query("SELECT delta FROM credit_ledger WHERE idempotency_key='order:manual'")).toEqual([{ delta: 5 }])
    expect((await f.request('/orders/manual/refund', { mode: 'local', note: 'refund actual payment' })).status).toBe(200)
    await f.balance(10)
    expect((await f.request('/generations/generation/fail', {})).status).toBe(200)
    await f.balance(20)
    expect((await f.request('/generations/generation/fail', {})).status).toBe(200)
    await f.balance(20)
    expect(await f.h.database.query("SELECT delta FROM credit_ledger WHERE idempotency_key='generation_refund:generation'")).toEqual([{ delta: 10 }])
    expect(await f.h.database.query("SELECT action FROM admin_audit WHERE target_id='manual' ORDER BY action")).toEqual([
      { action: 'order.mark_paid' }, { action: 'order.refund' }])
    expect(await f.h.database.query("SELECT status,refunded FROM generations WHERE id='generation'")).toEqual([{ status: 'failed', refunded: 1 }])
  } finally { await f.close() }
})

it('真实SDK/Redis探测和唯一审计；设置失败整退，统计读取当前运营支付商诊断', async () => {
  const f = await setup()
  try {
    for (const target of ['storage', 'kv']) {
      const response = await f.request(`/probes/${target}`, {})
      expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ status: 'ok' })
    }
    expect([...f.s3.objects.keys()]).toEqual([])
    expect(f.s3.requests.map(row => row.method)).toEqual(['PUT', 'HEAD', 'DELETE'])
    expect(f.s3.requests.every(row => row.signed)).toBe(true)
    expect(await f.h.database.query("SELECT target_id FROM admin_audit WHERE action='probe.run' ORDER BY target_id")).toEqual([{ target_id: 'kv' }, { target_id: 'storage' }])
    const before = await f.snapshot()
    expect((await f.request('/settings', { values: { paymentProvider: 'stripe' } })).status).toBe(400)
    expect(await f.snapshot()).toEqual(before)
    // 原生设置store合法写入运营覆盖，证明stats每请求取权威版本，不复用旧mock诊断。
    await createPostgresSettingsSaveStore(f.h.pool!).save({ adminId: 'admin', patch: { paymentProvider: 'stripe' }, now: '2026' })
    const response = await f.request('/stats'); expect(response.status).toBe(200)
    const body = await response.json() as { config: { key: string }[] }
    expect(body.config.map(issue => issue.key)).toEqual(expect.arrayContaining(['STRIPE_SECRET_KEY', 'STRIPE_PRODUCTS', 'STRIPE_WEBHOOK_SECRET']))
    expect(body.config.some(issue => issue.key === 'bindings')).toBe(false)
    expect(JSON.stringify(body)).not.toContain('fixture-password')
  } finally { await f.close() }
})

it('人工调积分真实PG审计尾错误整退，解除故障后恢复三账与唯一动作审计', async () => {
  const f = await setup()
  try {
    const before = await f.snapshot()
    await f.h.database.execute("CREATE FUNCTION reject_complete_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'complete admin audit failure' USING ERRCODE='23514'; END $$")
    await f.h.database.execute('CREATE TRIGGER reject_complete_audit BEFORE INSERT ON admin_audit FOR EACH ROW EXECUTE FUNCTION reject_complete_audit()')
    expect((await f.request('/users/owner/credits', { delta: 7, note: 'verified adjustment' })).status).toBe(500)
    expect(f.caught()).toBeInstanceOf(Error)
    expect((f.caught() as Error).message).toBe('complete admin audit failure')
    expect((f.caught() as Error).stack).toContain('complete admin audit failure')
    expect(await f.snapshot()).toEqual(before); await f.balance(10)
    await f.h.database.execute('DROP TRIGGER reject_complete_audit ON admin_audit')
    expect((await f.request('/users/owner/credits', { delta: 7, note: 'verified adjustment' })).status).toBe(200)
    await f.balance(17)
    expect(await f.h.database.query("SELECT action,target_id FROM admin_audit WHERE action='credits.adjust'")).toEqual([{ action: 'credits.adjust', target_id: 'owner' }])
    expect(await f.h.database.query("SELECT delta,reason FROM credit_ledger WHERE reason='admin_adjust'")).toEqual([{ delta: 7, reason: 'admin_adjust' }])
  } finally { await f.close() }
})
