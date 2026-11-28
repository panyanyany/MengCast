import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { expect, it } from 'vitest'
import { integrationTargets } from '../../vitest.integration.config'
import { createBusinessHarness } from './business-harness'
import { createAccountS3Fixture } from './native-account-s3-fixture'
import { createNativeServices } from '../../src/server/platform/native-services'
import { createNativeAccountRoutes } from '../../src/server/platform/native-account-routes'
import { createApiRedis } from '../../src/server/platform/redis-api'
import { installHttpSecurity } from '../../src/server/http-application'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { deletedEmailHash } from '../../src/server/auth'
import { createPostgresSettingsSaveStore } from '../../src/server/platform/database/postgres-settings-save-store'
import type { AppContext } from '../../src/server/types'
import type { PublicUser } from '../../src/shared/contracts'

/** 本叶两完整组使用真实PG/Redis和本机S3 SDK协议，不替代完整17组或Google外部认证验收。 */
async function setup(production = false) {
  const h = await createBusinessHarness('postgres')
  const redis = createApiRedis(integrationTargets(process.env).redisUrl)
  let s3: Awaited<ReturnType<typeof createAccountS3Fixture>> | undefined
  const project = `native-account-${randomUUID()}`
  const services = createNativeServices({ database: h.pool!, redis }, { project, payment: {} })
  try {
    s3 = await createAccountS3Fixture()
    const group = createNativeAccountRoutes({ pool: h.pool!, redis, storage: s3.storage }, services, {
      project, siteUrl: 'https://website.example', production, secureCookie: false, cookieName: 'sid', sessionSecret: 'native-account-fixture-secret-00000000',
      adminEmails: 'OWNER@example.com', googleClientId: null, googleOAuth: null,
      limit: { count: 30, seconds: 60 }, trustedMetadata: () => ({ clientIp: '127.0.0.1', country: 'DE' }),
    })
    const app = new Hono<AppContext>()
    installHttpSecurity(app, { trustedOrigins: ['http://localhost'], readSession: group.readSession })
    app.use('*', async (c, next) => { Object.defineProperty(c, 'env', { get() { throw new Error('native account must not read Env') } }); await next() })
    app.route('/api/auth', group.auth); app.route('/', group.account)
    const request = (path: string, options: { cookie?: string; body?: unknown; method?: string; origin?: string } = {}) => app.request(new Request(`http://localhost${path}`, {
      method: options.method ?? (options.body === undefined ? 'GET' : 'POST'), headers: {
        origin: options.origin ?? 'http://localhost', cookie: options.cookie ?? '', 'content-type': 'application/json' },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }))
    return { h, redis, s3, group, request, async close() {
      try {
        await services.cache.clear()
        await redis.run(async client => {
          const keys = await client.keys(`rate:${encodeURIComponent(project)}:*`)
          if (keys.length) await client.del(...keys)
        })
      } finally { try { await s3!.close() } finally { try { await redis.close() } finally { await h.close() } } }
    } }
  } catch (error) {
    try { await s3?.close() } finally { try { await redis.close() } finally { await h.close() } }
    throw error
  }
}

it('开发登录实际注册/发会话、管理员规则与动态设置赠送，导出及退出保本人隔离', async () => {
  const f = await setup()
  try {
    const login = await f.request('/api/auth/dev-login', { body: { email: 'owner@example.com' } })
    expect(login.status).toBe(200)
    const owner = (await login.json() as { user: PublicUser }).user
    const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]
    expect(cookie).toMatch(/^sid=/)
    expect(login.headers.get('set-cookie')).toContain('HttpOnly')
    expect(await f.h.database.query('SELECT role,country FROM users WHERE id=$1', [owner.id])).toEqual([{ role: 'admin', country: 'DE' }])
    await createPostgresSettingsSaveStore(f.h.pool!).save({ adminId: owner.id, patch: { signupBonusCredits: 7 }, now: new Date().toISOString() })
    const next = await f.request('/api/auth/dev-login', { body: { email: 'other@example.com' } })
    expect(next.status).toBe(200)
    const other = (await next.json() as { user: PublicUser }).user
    expect(other.credits).toBe(7)
    expect(await f.h.database.query('SELECT delta FROM credit_ledger WHERE user_id=$1', [other.id])).toEqual([{ delta: 7 }])
    expect(await f.h.database.query('SELECT remaining FROM credit_grants WHERE user_id=$1', [other.id])).toEqual([{ remaining: 7 }])
    const exported = await f.request('/api/account/export', { cookie })
    expect(exported.status).toBe(200)
    expect((await exported.json() as { account: { email: string } }).account.email).toBe('owner@example.com')
    const logout = await f.request('/api/auth/logout', { cookie, body: {} })
    expect(logout.status).toBe(200)
    expect((await f.request('/api/account/export', { cookie })).status).toBe(401)
    expect(await f.h.database.query('SELECT user_id FROM sessions WHERE user_id=$1', [owner.id])).toEqual([])
  } finally { await f.close() }
})

it('真实S3删除失败保留账户与会话；恢复后只删本人媒体并原生注销及会话撤销', async () => {
  const f = await setup()
  try {
    const login = await f.request('/api/auth/dev-login', { body: { email: 'owner@example.com' } })
    expect(login.status).toBe(200)
    const user = (await login.json() as { user: PublicUser }).user
    const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]
    // 有真实剩余批次才能证明注销回收，不用零余额绕过三账验证。
    await postPostgresLedger(f.h.pool!, { userId: user.id, delta: 17, reason: 'admin_adjust', idempotencyKey: `fixture:${user.id}` })
    const ownKeys = [`uploads/${user.id}/original`, `outputs/${user.id}/video`]
    const isolated = 'uploads/another-user/keep'
    for (const key of [...ownKeys, isolated]) await f.s3.storage.put(key, new Blob(['actual']).stream(), 'application/octet-stream')
    f.s3.failDeletes(true)
    const failed = await f.request('/api/account', { cookie, method: 'DELETE' })
    expect(failed.status).toBe(500)
    expect(failed.headers.get('set-cookie')).toBeNull()
    expect((await f.request('/api/account/export', { cookie })).status).toBe(200)
    expect([...f.s3.objects.keys()].sort()).toEqual([...ownKeys, isolated].sort())
    expect(await f.h.database.query('SELECT credits FROM users WHERE id=$1', [user.id])).toEqual([{ credits: 17 }])
    expect(await f.h.database.query('SELECT remaining FROM credit_grants WHERE user_id=$1', [user.id])).toEqual([{ remaining: 17 }])
    expect(await f.h.database.query('SELECT SUM(delta)::integer AS total FROM credit_ledger WHERE user_id=$1', [user.id])).toEqual([{ total: 17 }])
    f.s3.failDeletes(false)
    const deleted = await f.request('/api/account', { cookie, method: 'DELETE' })
    expect(deleted.status).toBe(200)
    expect([...f.s3.objects.keys()]).toEqual([isolated])
    expect(await f.h.database.query('SELECT id,status,email,name,avatar_url,google_sub,credits FROM users WHERE id=$1', [user.id]))
      .toEqual([{ id: user.id, status: 'deleted', email: `deleted+${user.id}@deleted.invalid`, name: null, avatar_url: null, google_sub: null, credits: 0 }])
    expect(await f.h.database.query('SELECT remaining FROM credit_grants WHERE user_id=$1', [user.id])).toEqual([{ remaining: 0 }])
    expect(await f.h.database.query('SELECT SUM(delta)::integer AS total FROM credit_ledger WHERE user_id=$1', [user.id])).toEqual([{ total: 0 }])
    expect(await f.h.database.query('SELECT delta,reason FROM credit_ledger WHERE idempotency_key=$1', [`account_deleted:${user.id}`]))
      .toEqual([{ delta: -17, reason: 'account_deleted' }])
    expect(await f.h.database.query('SELECT * FROM sessions WHERE user_id=$1', [user.id])).toEqual([])
    expect(await f.h.database.query('SELECT email_hash FROM deleted_accounts')).toEqual([{
      email_hash: await deletedEmailHash({ SESSION_SECRET: 'native-account-fixture-secret-00000000' }, 'owner@example.com'),
    }])
    expect((await f.request('/api/account/export', { cookie })).status).toBe(401)
  } finally { await f.close() }
})

it('完整Google入口未配置按原协议报告，production开发登录404且无注册副作用', async () => {
  const f = await setup(true)
  try {
    expect((await f.request('/api/auth/google/nonce')).status).toBe(503)
    expect((await f.request('/api/auth/google/start')).status).toBe(503)
    const callback = await f.request('/api/auth/google/callback')
    expect(callback.status).toBe(302)
    expect(callback.headers.get('location')).toBe('https://website.example/sign-in?error=oauth_state')
    expect((await f.request('/api/auth/dev-login', { body: { email: 'owner@example.com' } })).status).toBe(404)
    expect(await f.h.database.query('SELECT * FROM users')).toEqual([])
  } finally { await f.close() }
})
