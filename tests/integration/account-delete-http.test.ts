import { randomUUID } from 'node:crypto'
import { integrationTargets } from '../../vitest.integration.config'
import { createApiRedis } from '../../src/server/platform/redis-api'
import { createRedisRateLimit } from '../../src/server/platform/redis-rate-limit'
import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { describe, expect, it } from 'vitest'
import { createAccountRoutes, createAccountDeleteRoutes } from '../../src/server/routes/account'
import { accountRoutes } from '../../src/server/platform/workers-account-routes'
import { createD1AccountDeletionStore } from '../../src/server/platform/database/d1-account-deletion-store'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { createD1AccountExportStore, createPostgresAccountExportStore } from '../../src/server/platform/database/account-export-store'
import { createD1CreditTransactions } from '../../src/server/platform/database/d1-transactions'
import { createPostgresCreditTransactions } from '../../src/server/platform/database/postgres-transactions'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import { deletedEmailHash } from '../../src/server/auth'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const origin = 'https://localhost', secret = 'account-http-secret'
/** 真会话/账务/注销存储；隔离对象集合只模拟媒体边界，不代表S3真实联调。 */
async function setup(backend: BusinessBackend, defaults = false, complete = true) {
  const h = await createBusinessHarness(backend)
  // 默认Workers绑定桥接真实Redis限流，不因测试配置缺失绕过必需能力。
  const redis = defaults ? createApiRedis(integrationTargets(process.env).redisUrl) : undefined
  const project = `legacy-auth-${randomUUID()}`
  const limiter = redis ? createRedisRateLimit(redis, project, 'auth', 100, 60) : undefined
  const authLimiter = limiter ? { limit: ({ key }: { key: string }) => limiter.limit(key) } : undefined
  const close = async () => {
    try {
      if (redis) await redis.run(async client => {
        const keys = await client.keys(`rate:${encodeURIComponent(project)}:*`)
        if (keys.length) await client.del(...keys)
      })
    } finally { try { await redis?.close() } finally { await h.close() } }
  }
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  const transactions = h.d1 ? createD1CreditTransactions(h.d1) : createPostgresCreditTransactions(h.pool!)
  for (const id of ['owner', 'other']) {
    await h.seed({ userId: id, orderId: `${id}-order`, generationId: `${id}-generation` })
    await sessions.create({ id: await sha256Hex(id), userId: id, expiresAt: '2099', createdAt: '2026', userAgent: null, ip: null })
    await h.database.execute(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at) VALUES ('${id}','${id}','uploads/${id}/a','image/png',1,'2026')`)
    await h.database.execute(`INSERT INTO email_outbox(id,user_id,to_email,dedupe_key,template,next_attempt_at,created_at) VALUES ('${id}','${id}','${id}@example.com','${id}','test','2026','2026')`)
  }
  await sessions.create({ id: await sha256Hex('second'), userId: 'owner', expiresAt: '2099', createdAt: '2026', userAgent: null, ip: null })
  await transactions.execute({ accountIds: ['owner'], steps: [{ kind: 'ledger', entry: { userId: 'owner', delta: 17, reason: 'admin_adjust', idempotencyKey: 'initial' } }] })
  await h.database.execute("UPDATE users SET google_sub='google',name='Owner',avatar_url='avatar' WHERE id='owner'")
  const objects = new Set(['uploads/owner/a', 'uploads/owner/b', 'outputs/owner/video', 'uploads/other/a', 'outputs/other/video'])
  const events: string[] = []
  let mediaFailure: 'list' | 'delete' | undefined, unrelated = false, caught: unknown, original: unknown, stack: string | undefined
  const mediaError = new Error('media dependency unavailable')
  const media = {
    async list({ prefix, cursor }: { prefix: string; cursor?: string }) {
      events.push(`list:${prefix}`)
      expect(await h.database.first("SELECT status,credits FROM users WHERE id='owner'")).toEqual({ status: 'active', credits: 17 })
      if (mediaFailure === 'list') throw mediaError
      const keys = [...objects].filter(key => key.startsWith(prefix) && (!cursor || key > cursor)).sort()
      return { keys: unrelated ? ['uploads/other/a'] : keys.slice(0, 1), cursor: keys.length > 1 ? keys[0] : undefined }
    },
    async deleteMany(keys: readonly string[]) {
      events.push(`delete:${keys.join(',')}`)
      if (mediaFailure === 'delete') throw mediaError
      keys.forEach(key => objects.delete(key))
    },
  }
  const native = h.d1 ? createD1AccountDeletionStore(h.d1) : createPostgresAccountDeletionStore(h.pool!)
  const store: typeof native = {
    async preflight(id) { events.push('preflight'); return native.preflight(id) },
    async commit(command) {
      events.push('commit'); expect([...objects].some(key => key.startsWith('uploads/owner/') || key.startsWith('outputs/owner/'))).toBe(false)
      try { await native.commit(command) } catch (error) { original = error; stack = error instanceof Error ? error.stack : undefined; throw error }
    },
  }
  const deletion = { store, media, sessionSecret: secret, cookieName: '__Host-sid', secureCookie: true }
  const exported = { store: h.d1 ? createD1AccountExportStore(h.d1) : createPostgresAccountExportStore(h.pool!), limit: async () => {} }
  const host = new Hono<AppContext>()
  host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' }, (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  // 这里只验证独立宿主origin边界；真正app CSRF由旧account-routes单测和父E2E覆盖。
  host.use('*', async (c, next) => {
    c.set('authentication', { sessions, signup, adminEmails: [], readLoginSettings: async () => ({ signupBonusCredits: 0, signupBonusValidDays: 0, referralRewardCredits: 0 }) })
    if (!['GET', 'HEAD'].includes(c.req.method) && c.req.header('origin') !== origin) throw new ApiError(403, 'bad_origin')
    c.set('user', await loadSessionUser(c)); await next()
  })
  host.route('/', defaults ? accountRoutes : complete ? createAccountRoutes<AppContext>({ export: exported, deletion }) : createAccountDeleteRoutes<AppContext>(deletion))
  const env = defaults ? { AUTH_LIMITER: authLimiter, APP_ENV: 'development', DB: h.d1, SESSION_SECRET: secret, MEDIA: {
    async list(input: { prefix: string; cursor?: string }) { const result = await media.list(input); return { objects: result.keys.map(key => ({ key })), truncated: !!result.cursor, cursor: result.cursor } },
    delete: media.deleteMany,
  } } : { APP_ENV: 'production' }
  const request = (path = '/api/account', user = 'owner', method = 'DELETE', requestOrigin = origin) => host.request(origin+path,
    { method, headers: { cookie: user ? `${defaults ? 'sid' : '__Host-sid'}=${user}` : '', origin: requestOrigin } }, env as unknown as Env)
  return { ...h, close, request, objects, events, mediaError, error: () => ({ caught, original, stack }), failMedia: (kind: 'list' | 'delete') => { mediaFailure = kind }, unrelated: () => { unrelated = true } }
}
/** 订阅资格采用真实行，取消续费仍保留财务历史。 */
async function subscription(h: Awaited<ReturnType<typeof setup>>, cancel: number) {
  await h.database.execute(`INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,credits_per_month,amount_cents,currency,status,cancel_at_period_end,created_at,updated_at)
    VALUES ('sub','owner','mock','remote','plan','month',10,100,'USD','active',${cancel},'2026','2026')`)
}
/** 失败时账户三账、会话和Cookie必须保留；媒体无法随数据库回滚。 */
async function unchanged(h: Awaited<ReturnType<typeof setup>>, response: Response) {
  expect(response.headers.get('set-cookie')).toBeNull()
  expect(await h.database.first("SELECT status,credits FROM users WHERE id='owner'")).toEqual({ status: 'active', credits: 17 })
  expect(await h.database.query("SELECT id FROM sessions WHERE user_id='owner'")).toHaveLength(2)
  const state = await h.read({ userId: 'owner', orderId: 'owner-order', generationId: 'owner-generation' })
  expect(state).toMatchObject({ balance: 17, ledger: 17, grants: 17, order: 'pending', generation: 'queued' })
  expect(await h.database.query('SELECT * FROM deleted_accounts')).toEqual([])
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}原生注销HTTP`, () => {
  it('匿名401与宿主异origin403先于任何领域能力，独立DELETE工厂不挂导出', async () => {
    const h = await setup(backend, false, false)
    try {
      expect((await h.request(undefined, '')).status).toBe(401)
      expect((await h.request(undefined, 'owner', 'DELETE', 'https://other.example')).status).toBe(403)
      expect((await h.request('/api/account/export', 'owner', 'GET')).status).toBe(404); expect(h.events).toEqual([])
    } finally { await h.close() }
  })
  it('完整PG无DB组合成功分页删除本人媒体、全部会话/余额撤销与财务留档，显式secure cookie', async () => {
    const h = await setup(backend)
    try {
      await subscription(h, 1)
      expect((await h.request('/api/account/export', 'owner', 'GET')).status).toBe(200)
      const orders = await h.database.query('SELECT * FROM orders ORDER BY id')
      const response = await h.request(); expect(response.status).toBe(200); expect(await response.json()).toEqual({ ok: true })
      const cookie = response.headers.get('set-cookie')!
      expect(cookie).toContain('__Host-sid=;'); expect(cookie).toContain('Secure'); expect(cookie).toContain('Path=/'); expect(cookie).not.toContain('Domain=')
      expect([...h.objects]).toEqual(['uploads/other/a', 'outputs/other/video'])
      expect(h.events).toEqual(['preflight', 'list:uploads/owner/', 'delete:uploads/owner/a', 'list:uploads/owner/', 'delete:uploads/owner/b', 'list:outputs/owner/', 'delete:outputs/owner/video', 'commit'])
      expect(await h.database.first("SELECT email,google_sub,status,name,avatar_url,credits FROM users WHERE id='owner'"))
        .toEqual({ email: 'deleted+owner@deleted.invalid', google_sub: null, status: 'deleted', name: null, avatar_url: null, credits: 0 })
      for (const table of ['generations', 'uploads', 'email_outbox', 'sessions']) expect(await h.database.query(`SELECT user_id FROM ${table}`)).toEqual([{ user_id: 'other' }])
      expect(await h.database.query('SELECT * FROM orders ORDER BY id')).toEqual(orders)
      expect(await h.database.query('SELECT id FROM subscriptions')).toEqual([{ id: 'sub' }])
      expect(await h.database.query("SELECT delta,idempotency_key FROM credit_ledger WHERE reason='account_deleted'")).toEqual([{ delta: -17, idempotency_key: 'account_deleted:owner' }])
      expect(await h.database.query('SELECT email_hash FROM deleted_accounts')).toEqual([{ email_hash: await deletedEmailHash({ SESSION_SECRET: secret }, 'owner@example.com') }])
      const balance = await h.read({ userId: 'owner', orderId: 'owner-order', generationId: 'owner-generation' })
      expect(balance).toMatchObject({ balance: 0, ledger: 0, grants: 0, order: 'pending', generation: null })
      for (const token of ['owner', 'second']) expect((await h.request('/api/account/export', token, 'GET')).status).toBe(401)
    } finally { await h.close() }
  })
  it('有效自动续费订阅409且不清媒体、不清cookie或会话', async () => {
    const h = await setup(backend)
    try {
      await subscription(h, 0)
      const before = [...h.objects], response = await h.request()
      expect(response.status).toBe(409); expect(await response.json()).toMatchObject({ error: 'subscription_active' })
      expect([...h.objects]).toEqual(before); expect(h.events).toEqual(['preflight']); await unchanged(h, response)
    } finally { await h.close() }
  })
  for (const kind of ['list', 'delete'] as const) it(`媒体${kind}真实边界失败500保原对象且不清cookie/数据库`, async () => {
    const h = await setup(backend)
    try {
      h.failMedia(kind)
      const response = await h.request(); expect(response.status).toBe(500); expect(h.error().caught).toBe(h.mediaError)
      expect((h.error().caught as Error).stack).toBe(h.mediaError.stack); expect(h.events).not.toContain('commit'); await unchanged(h, response)
    } finally { await h.close() }
  })
  it('媒体前缀越界拒绝，不删除他人对象或提交数据库', async () => {
    const h = await setup(backend)
    try {
      h.unrelated(); const before = [...h.objects], response = await h.request()
      expect(response.status).toBe(500); expect(h.error().caught).toBeInstanceOf(Error)
      expect([...h.objects]).toEqual(before); expect(h.events).not.toContain('commit'); await unchanged(h, response)
    } finally { await h.close() }
  })
  it('真实尾部CHECK故障保原driver对象stack，全事务回滚且Cookie保留；已清媒体不冒称恢复', async () => {
    const h = await setup(backend)
    try {
      if (h.d1) {
        await h.database.execute('CREATE TABLE deletion_guard(ok INTEGER CONSTRAINT deletion_tail CHECK(ok=1))')
        await h.database.execute("CREATE TRIGGER deletion_tail BEFORE DELETE ON sessions WHEN OLD.user_id='owner' BEGIN INSERT INTO deletion_guard(ok) VALUES (0); END")
      } else {
        await h.database.execute('CREATE TABLE deletion_guard(ok INTEGER CONSTRAINT deletion_tail CHECK(ok=1))')
        await h.database.execute("CREATE FUNCTION reject_session_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO deletion_guard(ok) VALUES (0); RETURN OLD; END $$")
        await h.database.execute("CREATE TRIGGER deletion_tail BEFORE DELETE ON sessions FOR EACH ROW WHEN (OLD.user_id='owner') EXECUTE FUNCTION reject_session_delete()")
      }
      const response = await h.request(); expect(response.status).toBe(500)
      expect(h.error().caught).toBeInstanceOf(Error); expect(h.error().caught).toBe(h.error().original)
      expect((h.error().caught as Error).stack).toBe(h.error().stack); expect(h.error().stack).toBeTruthy()
      expect([...h.objects]).toEqual(['uploads/other/a', 'outputs/other/video']); await unchanged(h, response)
    } finally { await h.close() }
  })
})
it('默认Workers完整原生组合沿sid非secure及R2边界分页，成功后导出401', async () => {
  const h = await setup('d1', true)
  try {
    expect((await h.request('/api/account/export', 'owner', 'GET')).status).toBe(200)
    const response = await h.request(); expect(response.status).toBe(200)
    expect(response.headers.get('set-cookie')).toContain('sid=;'); expect(response.headers.get('set-cookie')).not.toContain('Secure')
    expect([...h.objects]).toEqual(['uploads/other/a', 'outputs/other/video'])
    expect((await h.request('/api/account/export', 'owner', 'GET')).status).toBe(401)
  } finally { await h.close() }
})
