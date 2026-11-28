import { randomUUID } from 'node:crypto'
import { integrationTargets } from '../../vitest.integration.config'
import { createApiRedis } from '../../src/server/platform/redis-api'
import { createRedisRateLimit } from '../../src/server/platform/redis-rate-limit'
import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { app } from '../../src/server/app'
import type { AuthenticationDependencies, LoginSettings } from '../../src/server/auth-dependencies'
import * as google from '../../src/server/google'
import { referralIpHash } from '../../src/server/referrals'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import type { AppContext, UserRow } from '../../src/server/types'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const origin = 'http://localhost'
const secret = 'native-auth-secret-0123456789abcdef'
let profile = { sub: 'google-sub', email: 'login@example.com', name: 'Login', picture: null }
afterEach(() => vi.restoreAllMocks())

/** 默认完整 app 共用实际会话中间件；数据库与限流分别由原生存储和Redis提供。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  // 默认Workers绑定桥接真实Redis限流，不因测试配置缺失绕过必需能力。
  const redis = createApiRedis(integrationTargets(process.env).redisUrl)
  const project = `legacy-auth-${randomUUID()}`
  const limiter = createRedisRateLimit(redis, project, 'auth', 100, 60)
  const authLimiter = { limit: ({ key }: { key: string }) => limiter.limit(key) }
  const close = async () => {
    try {
      await redis.run(async client => {
        const keys = await client.keys(`rate:${encodeURIComponent(project)}:*`)
        if (keys.length) await client.del(...keys)
      })
    } finally { try { await redis.close() } finally { await h.close() } }
  }
  const settings: LoginSettings = { signupBonusCredits: 5, signupBonusValidDays: 30, referralRewardCredits: 3 }
  const deps: AuthenticationDependencies = {
    signup: h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!),
    sessions: h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!),
    readLoginSettings: vi.fn(async () => ({ ...settings })), adminEmails: [], sessionSecret: secret,
  }
  const env = { AUTH_LIMITER: authLimiter, APP_ENV: 'development', SITE_URL: origin, ADMIN_EMAILS: '',
    SESSION_SECRET: 'different-env-secret', GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'client-secret' } as Env
  let user: UserRow | null | undefined
  const outer = new Hono<AppContext>()
  outer.use('*', async (c, next) => {
    c.set('authentication', deps)
    await next()
    user = c.get('user')
  })
  outer.route('/', app)
  const post = (path: string, body: unknown, cookie = '') => outer.request(`${origin}${path}`, {
    method: 'POST', headers: { origin, 'content-type': 'application/json', cookie, 'cf-connecting-ip': '127.0.0.1' }, body: JSON.stringify(body),
  }, env)
  return { ...h, close, deps, settings, env, outer, post, user: () => user }
}

type Harness = Awaited<ReturnType<typeof setup>>
type LoginKind = 'dev' | 'callback' | 'one-tap'

/** Google 验证响应使用既有替身；注册、Cookie、会话和登出均运行真实 app。 */
async function login(h: Harness, kind: LoginKind, email: string, cookie = '') {
  profile = { ...profile, email, sub: `sub:${email}` }
  if (kind === 'callback') return h.outer.request(`${origin}/api/auth/google/callback?state=expected&code=test`, {
    headers: { cookie: `oauth_state=${encodeURIComponent('expected|verifier|nonce|/dashboard')};${cookie}`, 'cf-connecting-ip': '127.0.0.1' },
  }, h.env)
  if (kind === 'one-tap') return h.post('/api/auth/google/one-tap', { credential: 'verified-credential' }, `g_nonce=nonce;${cookie}`)
  return h.post('/api/auth/dev-login', { email }, cookie)
}

const sessionCookie = (response: Response) => response.headers.get('set-cookie')?.match(/\bsid=[^;]+/)?.[0] ?? ''

describe.each(['d1', 'postgres'] as const)('%s 实际登录 HTTP 原生依赖', (backend) => {
  it.each(['dev', 'callback', 'one-tap'] as const)('%s 当前配置只读一次，邀请/赠送幂等，cookie 经主中间件加载和登出', async (kind) => {
    const h = await setup(backend)
    vi.spyOn(google, 'exchangeGoogleCode').mockImplementation(async () => profile)
    vi.spyOn(google, 'verifyGoogleIdToken').mockImplementation(async () => profile)
    try {
      await h.database.execute("INSERT INTO users(id,email,referral_code,created_at) VALUES ('inviter','inviter@example.com','ABCDEFGH','2026-10-27')")
      for (const [email, amount] of [['first@example.com', 5], ['first@example.com', 5], ['new@example.com', 9]] as const) {
        const response = await login(h, kind, email, 'vt_ref=ABCDEFGH')
        expect(response.status).toBe(kind === 'callback' ? 302 : 200)
        expect(response.headers.get('set-cookie')).toContain('vt_ref=;')
        const user = await h.database.first<{ id: string; credits: number }>('SELECT id,credits FROM users WHERE email=' + (h.d1 ? '?' : '$1'), [email])
        expect(user!.credits).toBe(amount)
        const cookie = sessionCookie(response)
        expect(cookie).toMatch(/^sid=.+/)
        // 健康检查刻意不加载会话；nonce路由经过真实认证中间件且不额外读取登录设置。
        const loaded = await h.outer.request(`${origin}/api/auth/google/nonce`, { headers: { cookie } }, h.env)
        expect(loaded.status).toBe(200)
        expect(h.user()?.id).toBe(user!.id)
        expect((await h.post('/api/auth/logout', {}, cookie)).status).toBe(200)
        await h.outer.request(`${origin}/api/auth/google/nonce`, { headers: { cookie } }, h.env)
        expect(h.user()).toBeNull()
        h.settings.signupBonusCredits = 9
      }
      expect(h.deps.readLoginSettings).toHaveBeenCalledTimes(3)
      if (kind === 'callback') expect(google.exchangeGoogleCode).toHaveBeenCalledWith('test', expect.any(Object), { verifier: 'verifier', nonce: 'nonce' })
      if (kind === 'one-tap') expect(google.verifyGoogleIdToken).toHaveBeenCalledWith('verified-credential', 'client', 'nonce')
      expect(await h.database.query('SELECT delta FROM credit_ledger ORDER BY delta')).toEqual([{ delta: 5 }, { delta: 9 }])
      expect(await h.database.query('SELECT inviter_id,ip_hash,status FROM referrals ORDER BY invitee_id'))
        .toEqual(Array.from({ length: 2 }, () => ({ inviter_id: 'inviter', ip_hash: expect.any(String), status: 'pending' })))
      expect(await h.database.first('SELECT ip_hash FROM referrals LIMIT 1'))
        .toEqual({ ip_hash: await referralIpHash(secret, '127.0.0.1') })
      expect(await h.database.query('SELECT * FROM sessions')).toEqual([])
    } finally { await h.close() }
  })

  it('暂停邀请不绑定，有效 cookie 清除且配置不回退 Env', async () => {
    const h = await setup(backend)
    try {
      h.settings.referralRewardCredits = 0
      await h.database.execute("INSERT INTO users(id,email,referral_code,created_at) VALUES ('inviter','inviter@example.com','ABCDEFGH','2026-10-27')")
      const response = await login(h, 'dev', 'paused@example.com', 'vt_ref=ABCDEFGH')
      expect(response.status).toBe(200)
      expect(response.headers.get('set-cookie')).toContain('vt_ref=;')
      expect(h.deps.readLoginSettings).toHaveBeenCalledOnce()
      expect(await h.database.query('SELECT * FROM referrals')).toEqual([])
    } finally { await h.close() }
  })

  it.each(['dev', 'callback', 'one-tap'] as const)('%s 封禁拒绝且不写登录 Cookie', async (kind) => {
    const h = await setup(backend)
    vi.spyOn(google, 'exchangeGoogleCode').mockImplementation(async () => profile)
    vi.spyOn(google, 'verifyGoogleIdToken').mockImplementation(async () => profile)
    try {
      await h.database.execute("INSERT INTO users(id,email,status,created_at) VALUES ('banned','banned@example.com','banned','2026-10-27')")
      const response = await login(h, kind, 'banned@example.com')
      if (kind === 'callback') {
        expect(response.status).toBe(302)
        expect(response.headers.get('location')).toBe(`${origin}/sign-in?error=account_disabled`)
      }
      else expect(response.status).toBe(403)
      expect(sessionCookie(response)).toBe('')
      expect(await h.database.query('SELECT * FROM sessions')).toEqual([])
      expect(h.deps.readLoginSettings).toHaveBeenCalledOnce()
    } finally { await h.close() }
  })

  it('未知真实注册 CHECK 不转业务冲突，不写 Cookie 或半注册账户', async () => {
    const h = await setup(backend)
    const logger = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(google, 'verifyGoogleIdToken').mockImplementation(async () => profile)
    try {
      if (h.d1) {
        await h.database.execute('CREATE TABLE login_guard(ok INTEGER CONSTRAINT unknown_login_guard CHECK(ok=1))')
        await h.database.execute(`CREATE TRIGGER reject_login BEFORE INSERT ON users
          WHEN NEW.email='broken@example.com' BEGIN INSERT INTO login_guard VALUES(0); END`)
      } else await h.database.execute("ALTER TABLE users ADD CONSTRAINT unknown_login_guard CHECK(email<>'broken@example.com')")
      const response = await login(h, 'one-tap', 'broken@example.com')
      expect(response.status).toBe(500)
      expect(await response.json()).toEqual({ error: 'internal_error' })
      const error = logger.mock.calls[0]?.[0]
      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({ stack: expect.any(String), message: expect.stringContaining('unknown_login_guard') })
      expect(sessionCookie(response)).toBe('')
      expect(await h.database.query('SELECT * FROM users')).toEqual([])
      expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
      expect(await h.database.query('SELECT * FROM sessions')).toEqual([])
    } finally { await h.close() }
  })

  it('未知配置错误保留原对象，不写用户或会话', async () => {
    const h = await setup(backend)
    const original = new Error('login configuration unavailable')
    const logger = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(h.deps.readLoginSettings).mockRejectedValue(original)
    try {
      const response = await login(h, 'dev', 'unknown@example.com')
      expect(response.status).toBe(500)
      expect(await response.json()).toEqual({ error: 'internal_error' })
      expect(logger).toHaveBeenCalledWith(original)
      expect(sessionCookie(response)).toBe('')
      expect(await h.database.query('SELECT * FROM users')).toEqual([])
      expect(await h.database.query('SELECT * FROM sessions')).toEqual([])
    } finally { await h.close() }
  })
})
