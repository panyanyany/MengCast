import { createD1SettingsSaveStore } from '#/server/platform/database/d1-settings-save-store'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { app } from '#/server/app'
import * as google from '#/server/google'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

const ORIGIN = 'http://localhost'
const profile = { sub: 'google-test-sub', email: 'auth@example.com', name: '登录测试', picture: null }

describe('认证 HTTP 入口保持会话与权限边界', () => {
  let sqlite: DatabaseSync
  let env: Env
  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:')
    migrate(sqlite)
    // 测试显式提供限流能力，不能依赖产品缺配置放行。
    env = { AUTH_LIMITER: { limit: async () => ({ success: true }) }, DB: d1Shim(sqlite), KV: kvShim(), APP_ENV: 'development', SITE_URL: ORIGIN,
      ADMIN_EMAILS: '', SESSION_SECRET: 'test-session-secret-0123456789abcdef',
      GOOGLE_CLIENT_ID: 'test-client', GOOGLE_CLIENT_SECRET: 'test-client-secret' } as unknown as Env
  })
  afterEach(() => { sqlite.close(); vi.restoreAllMocks() })

  // 通过公共入口发送请求，包含真实 CSRF 和会话中间件，不单独组装测试路由。
  const post = (path: string, body: unknown = {}, headers = {}, origin = ORIGIN) => app.request(`${origin}${path}`, {
    method: 'POST', headers: { origin, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  }, env)
  const login = () => post('/api/auth/dev-login', { email: profile.email })
  const sessionCount = () => sqlite.prepare('SELECT COUNT(*) AS n FROM sessions').get()

  it.each([
    ['production', ORIGIN, {}], ['staging', ORIGIN, {}], ['development', 'https://public.example', {}],
    ['development', ORIGIN, { 'x-forwarded-for': '127.0.0.1' }],
    ['development', ORIGIN, { forwarded: 'for=127.0.0.1' }],
    ['development', ORIGIN, { 'cf-connecting-ip': '203.0.113.1' }],
  ])('开发登录拒绝环境 %s、地址 %s、代理头 %j', async (mode, origin, headers) => {
    env.APP_ENV = mode
    const response = await post('/api/auth/dev-login', { email: profile.email }, headers, origin)
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ error: 'not_found' })
    expect(sessionCount()).toEqual({ n: 0 })
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 0 })
  })

  it('拒绝跨站、非法邮箱和封禁账号，不创建会话', async () => {
    expect((await post('/api/auth/dev-login', {}, { origin: 'https://attacker.example' })).status).toBe(403)
    expect((await post('/api/auth/dev-login', { email: 'invalid' })).status).toBe(400)
    await login()
    sqlite.exec("UPDATE users SET status = 'banned'; DELETE FROM sessions")
    const rejected = await login()
    expect(rejected.status).toBe(403)
    expect(await rejected.json()).toMatchObject({ error: 'account_disabled' })
    expect(sessionCount()).toEqual({ n: 0 })
  })

  it('dev-login 真入口返回赠送余额，重复登录不重复记账', async () => {
    await createD1SettingsSaveStore(env.DB).save({ adminId: 'settings-fixture', patch: { signupBonusCredits: 5 }, now: '2026-10-27' })
    for (let i = 0; i < 2; i++) {
      const response = await login()
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ user: { email: profile.email, credits: 5 } })
      expect(response.headers.get('set-cookie')).toContain('sid=')
    }
    expect(sqlite.prepare('SELECT credits FROM users').all()).toEqual([{ credits: 5 }])
    expect(sqlite.prepare('SELECT delta FROM credit_ledger').all()).toEqual([{ delta: 5 }])
    expect(sqlite.prepare('SELECT remaining FROM credit_grants').all()).toEqual([{ remaining: 5 }])
    expect(sessionCount()).toEqual({ n: 2 })
    // 前次登录已填缓存；真实保存的新版本必须让下次注册读取当前奖励。
    await createD1SettingsSaveStore(env.DB).save({ adminId: 'settings-fixture', patch: { signupBonusCredits: 9 }, now: '2026-10-27' })
    const current = await post('/api/auth/dev-login', { email: 'current@example.com' })
    expect(current.status).toBe(200)
    expect(await current.json()).toMatchObject({ user: { credits: 9 } })
  })

  it('登录后可读取当前账号；登出删除会话且旧 cookie 不再认证', async () => {
    const response = await login()
    expect(response.status).toBe(200)
    const cookie = response.headers.get('set-cookie')!.split(';')[0]!
    const me = () => app.request(`${ORIGIN}/api/me`, { headers: { cookie } }, env)
    expect(await (await me()).json()).toMatchObject({ user: { email: profile.email } })
    expect(sessionCount()).toEqual({ n: 1 })
    const logout = await post('/api/auth/logout', {}, { cookie })
    expect(await logout.json()).toEqual({ ok: true })
    expect(logout.headers.get('set-cookie')).toContain('sid=;')
    expect(sessionCount()).toEqual({ n: 0 })
    expect(await (await me()).json()).toMatchObject({ user: null })
  })

  it('OAuth 拒绝错误 state；成功后保留合法回跳并拒绝站外回跳', async () => {
    vi.spyOn(google, 'exchangeGoogleCode').mockResolvedValue(profile)
    const callback = (state: string, redirect: string) => app.request(`${ORIGIN}/api/auth/google/callback?state=${state}&code=test`, {
      headers: { cookie: `oauth_state=${encodeURIComponent(`expected|verifier|nonce|${redirect}`)}` },
    }, env)
    const rejected = await callback('wrong', '/dashboard')
    expect(rejected.headers.get('location')).toBe(`${ORIGIN}/sign-in?error=oauth_state`)
    expect(sessionCount()).toEqual({ n: 0 })
    for (const [redirect, expected] of [['/pricing?a=1|2', '/pricing?a=1|2'], ['https://attacker.example', '/dashboard']]) {
      const response = await callback('expected', redirect!)
      expect(response.status).toBe(302)
      expect(response.headers.get('location')).toBe(`${ORIGIN}${expected}`)
      expect(response.headers.get('set-cookie')).toContain('oauth_state=;')
    }
    expect(sessionCount()).toEqual({ n: 2 })
  })

  it('OAuth 起点清理站外回跳；One Tap nonce 带生产安全属性', async () => {
    const start = await app.request(`${ORIGIN}/api/auth/google/start?redirect=https://attacker.example`, {}, env)
    expect(decodeURIComponent(start.headers.get('set-cookie')!)).toContain('|/dashboard;')
    env.APP_ENV = 'production'
    const response = await app.request(`${ORIGIN}/api/auth/google/nonce`, {}, env)
    const { nonce } = await response.json() as { nonce: string }
    expect(nonce).toBeTruthy()
    expect(response.headers.get('set-cookie')).toContain(`g_nonce=${nonce};`)
    expect(response.headers.get('set-cookie')).toContain('Path=/api/auth/google')
    expect(response.headers.get('set-cookie')).toMatch(/HttpOnly; Secure; SameSite=Strict/)
    expect(response.headers.get('cache-control')).toBe('no-store')
  })
})
