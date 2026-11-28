import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createGoogleOAuthRoutes } from '../../src/server/platform/workers-auth-login-routes'
import { readSessionUser } from '../../src/server/accounts/session-request'
import { getSettings } from '../../src/server/settings'
import { createD1SettingsStore, createPostgresSettingsStore } from '../../src/server/platform/database/settings-store'
import { createD1SettingsSaveStore } from '../../src/server/platform/database/d1-settings-save-store'
import { createPostgresSettingsSaveStore } from '../../src/server/platform/database/postgres-settings-save-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import type { AppContext } from '../../src/server/types'
import { ApiError, base64Url } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const clientId = 'isolated-google-client'
const config = { clientId, clientSecret: 'isolated-google-secret', redirectUri: 'https://api.example/api/auth/google/callback' }
let keys: CryptoKeyPair, jwk: JsonWebKey
beforeAll(async () => {
  const generated = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'])
  if (!('privateKey' in generated)) throw new Error('Expected signing key pair')
  keys = generated; jwk = await crypto.subtle.exportKey('jwk', keys.publicKey)
})
afterEach(() => vi.restoreAllMocks())
const encode = (value: unknown) => base64Url(new TextEncoder().encode(JSON.stringify(value)))
/** 本地RSA真实签名；只替换外部JWKS响应，不替换验证器或注册业务。 */
async function token(nonce: string, claims: Record<string, unknown> = {}) {
  const input = `${encode({ alg: 'RS256', kid: 'fixture' })}.${encode({ iss: 'https://accounts.google.com', aud: clientId,
    exp: Math.floor(Date.now() / 1000) + 600, sub: 'google-user', email: 'google@example.com', email_verified: true, nonce, ...claims })}`
  return `${input}.${base64Url(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(input))))}`
}
/** 真实双库与权威设置；WeakMap模拟宿主可信连接上下文，不读取客户端CF头。 */
async function setup(backend: BusinessBackend, secureCookie = false, configured = true) {
  const h = await createBusinessHarness(backend)
  try {
    await h.database.execute("INSERT INTO users(id,email,role,created_at) VALUES('admin','admin@example.com','admin','old')")
    const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
    const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
    const store = h.d1 ? createD1SettingsStore(h.d1) : createPostgresSettingsStore(h.pool!)
    const save = h.d1 ? createD1SettingsSaveStore(h.d1) : createPostgresSettingsSaveStore(h.pool!)
    const cache = new Map<string, string>(), metadata = new WeakMap<Request, { clientIp: string | null; country: string | null }>()
    let reads = 0, allowed = true, caught: unknown, dependencyError: Error | undefined
    let exchangeNonce = '', claims: Record<string, unknown> = {}, corrupt = false, exchangeStatus = 200
    const exchanges: URLSearchParams[] = []
    const limitKeys: string[] = [], errors: unknown[] = []
    const observedSignup = { signup: async (...args: Parameters<typeof signup.signup>) => {
      try { return await signup.signup(...args) } catch (error) { errors.push(error); throw error }
    } }
    const patch = (value: unknown) => save.save({ adminId: 'admin', patch: value, now: new Date().toISOString() })
    await patch({ signupBonusCredits: 7, signupBonusValidDays: 2 })
    const host = new Hono<AppContext>()
    host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
      (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
    host.route('/api/auth', createGoogleOAuthRoutes({ authentication: { signup: observedSignup, sessions, adminEmails: [],
      readLoginSettings: () => { reads++; return getSettings({ store, cache: { get: async key => cache.get(key) ?? null,
        put: async (key, value) => { cache.set(key, value) }, delete: async key => { cache.delete(key) } } }) } },
      siteUrl: 'https://website.example', config: configured ? config : null, secureCookie,
      issuance: { sessions, cookieName: secureCookie ? '__Host-sid' : 'sid', secureCookie },
      trustedMetadata: request => metadata.get(request) ?? { clientIp: null, country: null },
      limiter: { limit: async key => { limitKeys.push(key); if (dependencyError) throw dependencyError; return { success: allowed } } } }))
    const request = (path: string, cookie = '', trusted: { clientIp: string | null; country: string | null } = { clientIp: null, country: null }, form?: URLSearchParams) => {
      const req = new Request(`https://localhost/api/auth/google/${path}`, { method: form ? 'POST' : 'GET', body: form, headers: { cookie,
        'cf-connecting-ip': '198.51.100.9', 'cf-ipcountry': 'US' } })
      metadata.set(req, trusted); return host.fetch(req)
    }
    const snapshot = async (): Promise<Record<string, Record<string, unknown>[]>> => ({ ...await recoveryStoreSnapshot(h),
      generation_submissions: await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage') })
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input) === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [{ ...jwk, kid: 'fixture' }] })
      expect(String(input)).toBe('https://oauth2.googleapis.com/token')
      if (dependencyError) throw dependencyError
      exchanges.push(new URLSearchParams(String(init?.body)))
      let idToken = await token(exchangeNonce, claims)
      if (corrupt) { const parts = idToken.split('.'); parts[2] = `${parts[2]![0] === 'A' ? 'B' : 'A'}${parts[2]!.slice(1)}`; idToken = parts.join('.') }
      return Response.json({ id_token: idToken }, { status: exchangeStatus })
    })
    return { ...h, sessions, request, patch, snapshot, fetch, limitKeys, errors, exchanges, reads: () => reads, caught: () => caught,
      reject: () => { allowed = false }, failExchange: (error: Error) => { dependencyError = error },
      exchange: (nonce: string, overrides: Record<string, unknown> = {}, badSignature = false, status = 200) => {
        exchangeNonce = nonce; claims = overrides; corrupt = badSignature; exchangeStatus = status
      } }

  } catch (error) { await h.close(); throw error }
}


/** 读取真实start cookie；保留完整路径以核对含竖线的安全回跳。 */
async function begin(f: Awaited<ReturnType<typeof setup>>, redirect = '/pricing?a=1|2', form?: URLSearchParams) {
  const res = await f.request(`start?redirect=${encodeURIComponent(redirect)}`, '', undefined, form)
  expect(res.status).toBe(302)
  const headers = res.headers.getSetCookie()
  const stateCookie = headers.find(value => value.startsWith('oauth_state='))?.split(';')[0] ?? ''
  const cookie = headers.map(value => value.split(';')[0]!).filter(value => !value.endsWith('=')).join('; ')
  const [state, verifier, nonce, ...rest] = decodeURIComponent(stateCookie.slice('oauth_state='.length)).split('|')
  if (!state || !verifier || !nonce) throw new Error('Missing real OAuth start cookie')
  return { res, cookie, state, verifier, nonce, redirect: rest.join('|') }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}原生OAuth HTTP`, () => {
  it.each([false, true])('secure=%s真实PKCE交换/RSA验证/注册签发及竖线回跳，metadata逐请求读取', async secure => {
    const f = await setup(backend, secure)
    try {
      const start = await begin(f), params = new URL(start.res.headers.get('location')!).searchParams
      expect(start.res.status).toBe(302); expect(start.redirect).toBe('/pricing?a=1|2')
      expect(params.get('state')).toBe(start.state); expect(params.get('nonce')).toBe(start.nonce)
      expect(params.get('code_challenge_method')).toBe('S256')
      expect(params.get('code_challenge')).toBe(base64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(start.verifier)))))
      expect(params.get('redirect_uri')).toBe(config.redirectUri)
      const header = start.res.headers.get('set-cookie')!
      for (const part of ['HttpOnly', 'SameSite=Lax', 'Path=/api/auth/google', 'Max-Age=600']) expect(header).toContain(part)
      expect(/; Secure(?:;|$)/i.test(header)).toBe(secure)
      f.exchange(start.nonce)
      const res = await f.request(`callback?state=${start.state}&code=actual-code`, start.cookie, { clientIp: '203.0.113.2', country: 'NZ' })
      expect(res.status).toBe(302); expect(res.headers.get('location')).toBe('https://website.example/pricing?a=1|2')
      expect(f.exchanges[0]?.get('code_verifier')).toBe(start.verifier)
      expect(f.exchanges[0]?.get('code')).toBe('actual-code'); expect(f.exchanges[0]?.get('redirect_uri')).toBe(config.redirectUri)
      expect(f.exchanges[0]?.get('grant_type')).toBe('authorization_code')
      expect(f.exchanges[0]?.get('client_id')).toBe(clientId)
      expect(f.exchanges[0]?.has('client_secret')).toBe(true)
      const name = secure ? '__Host-sid' : 'sid', cookies = res.headers.get('set-cookie')!
      expect(cookies).toContain('oauth_state=;')
      const sid = cookies.split(',').map(part => part.trim()).find(part => part.startsWith(`${name}=`))!.split(';')[0]!
      expect((await readSessionUser(new Request('https://localhost', { headers: { cookie: sid } }), { sessions: f.sessions, cookieName: name }))?.email).toBe('google@example.com')
      expect(await f.database.query("SELECT country,credits FROM users WHERE email='google@example.com'")).toEqual([{ country: 'NZ', credits: 7 }])
      expect(await f.database.query('SELECT ip FROM sessions')).toEqual([{ ip: '203.0.113.2' }])
      expect(f.reads()).toBe(1)
    } finally { await f.close() }
  })
  it.each(['missing', 'wrong-state', 'old-cookie', 'missing-code'])('%s先清state再拒绝，十八表零写且不交换token', async kind => {
    const f = await setup(backend)
    try {
      const before = await f.snapshot()
      const cookie = kind === 'missing' ? '' : kind === 'old-cookie' ? 'oauth_state=s|/dashboard' : 'oauth_state=s|verifier|nonce|/dashboard'
      const res = await f.request(`callback?state=${kind === 'wrong-state' ? 'wrong' : 's'}${kind === 'missing-code' ? '' : '&code=code'}`, cookie)
      expect(res.status).toBe(302); expect(res.headers.get('location')).toBe('https://website.example/sign-in?error=oauth_state')
      expect(res.headers.get('set-cookie')).toContain('oauth_state=;')
      expect(f.fetch).not.toHaveBeenCalled(); expect(f.reads()).toBe(0); expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it.each(['signature', 'nonce', 'token-http'])('%s真实token/签名拒绝，无注册和session，保原错误回跳', async kind => {
    const f = await setup(backend)
    try {
      const start = await begin(f), before = await f.snapshot()
      f.exchange(kind === 'nonce' ? 'wrong' : start.nonce, {}, kind === 'signature', kind === 'token-http' ? 502 : 200)
      const res = await f.request(`callback?state=${start.state}&code=code`, start.cookie)
      expect(res.headers.get('location')).toBe(`https://website.example/sign-in?error=${kind === 'signature' ? 'google_invalid_id_token' : kind === 'nonce' ? 'oauth_state' : 'google_token_exchange_failed'}`)
      expect(res.headers.get('set-cookie')).toContain('oauth_state=;')
      expect(res.headers.get('set-cookie')).not.toMatch(/(?:^|, )sid=/)
      expect(f.reads()).toBe(0); expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it('外部redirect经原safeRedirectPath回dashboard，未知交换Error原对象/stack写日志', async () => {
    const f = await setup(backend)
    try {
      const start = await begin(f, '//evil.example'), before = await f.snapshot()
      expect(start.redirect).toBe('/dashboard')
      const error = new Error('isolated token transport failure'), stack = error.stack
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      f.failExchange(error)
      const res = await f.request(`callback?state=${start.state}&code=code`, start.cookie)
      expect(res.headers.get('location')).toBe('https://website.example/sign-in?error=oauth_failed')
      expect(log).toHaveBeenCalledExactlyOnceWith(error); expect(error.stack).toBe(stack)
      expect(res.headers.get('set-cookie')).toContain('oauth_state=;'); expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it('真实注册CHECK原错误保日志对象/stack且十八表回滚，无sessioncookie', async () => {
    const f = await setup(backend)
    try {
      await f.database.execute('CREATE TABLE oauth_guard(ok INTEGER CONSTRAINT google_oauth_check CHECK(ok=1))')
      if (f.d1) await f.database.execute('CREATE TRIGGER oauth_guard AFTER INSERT ON users BEGIN INSERT INTO oauth_guard VALUES(0); END')
      else {
        await f.database.execute('CREATE FUNCTION oauth_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO oauth_guard VALUES(0); RETURN NEW; END $$')
        await f.database.execute('CREATE TRIGGER oauth_guard AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION oauth_guard()')
      }
      const start = await begin(f), before = await f.snapshot(), log = vi.spyOn(console, 'error').mockImplementation(() => {})
      f.exchange(start.nonce)
      const res = await f.request(`callback?state=${start.state}&code=code`, start.cookie)
      expect(res.headers.get('location')).toBe('https://website.example/sign-in?error=oauth_failed')
      expect(f.errors).toHaveLength(1); expect(log).toHaveBeenCalledExactlyOnceWith(f.errors[0])
      const error = f.errors[0]
      expect(error instanceof Error ? error.message : '').toContain('google_oauth_check')
      expect(error instanceof Error ? error.stack : undefined).toBeTruthy()
      expect(res.headers.get('set-cookie')).not.toMatch(/(?:^|, )sid=/); expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it('缺配置503、限流429保持顺序且不写库', async () => {
    const f = await setup(backend, false, false)
    try {
      const before = await f.snapshot()
      expect((await f.request('start')).status).toBe(503)
      const callback = await f.request('callback?state=s&code=c', 'oauth_state=s|verifier|nonce|/dashboard')
      expect(callback.status).toBe(503); expect(callback.headers.get('set-cookie')).toContain('oauth_state=;')
      f.reject(); expect((await f.request('start')).status).toBe(429)
      expect(f.fetch).not.toHaveBeenCalled(); expect(f.reads()).toBe(0); expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
})

/** 默认Workers接线不采信请求Host，错误回跳也必须返回固定网站。 */
it('Workers OAuth回调固定API且坏state回网站，拒绝Host替换', async () => {
  const routes = new Hono<AppContext>().route('/api/auth', createGoogleOAuthRoutes())
  const env = { SITE_URL: 'https://website.example', API_URL: 'https://api.example', APP_ENV: 'development',
    GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: config.clientSecret,
    AUTH_LIMITER: { limit: async () => ({ success: true }) } } as unknown as Env
  const start = await routes.request('https://forged.example/api/auth/google/start?redirect=//evil.example', {}, env)
  expect(start.status).toBe(302)
  expect(new URL(start.headers.get('location')!).searchParams.get('redirect_uri')).toBe(config.redirectUri)
  const callback = await routes.request('https://forged.example/api/auth/google/callback', {}, env)
  expect(callback.status).toBe(302)
  expect(callback.headers.get('location')).toBe('https://website.example/sign-in?error=oauth_state')
})


for (const backend of ['d1', 'postgres'] as const) for (const allowed of [true, false]) {
  it(`${backend}/OAuth表单允许归因=${allowed}，真实PKCE注册首触且短期cookie消费删除`, async () => {
    const f = await setup(backend, true)
    try {
      const signal = allowed ? Buffer.from(JSON.stringify({ first: { utm_source: 'oauth-first', utm_medium: 'email', utm_campaign: 'original' },
        last: { utm_source: 'oauth-last' } })).toString('base64url') : 'none'
      const start = await begin(f, '/dashboard', new URLSearchParams({ attribution: signal }))
      const contextCookie = start.res.headers.getSetCookie().find(value => value.startsWith('oauth_attr='))
      expect(contextCookie).toContain('HttpOnly'); expect(contextCookie).toContain('Secure')
      expect(contextCookie).toContain('Path=/api/auth/google'); expect(contextCookie).toContain('Max-Age=600')
      expect(contextCookie).not.toContain('Domain=')
      expect(new URL(start.res.headers.get('location')!).searchParams.has('attribution')).toBe(false)
      f.exchange(start.nonce)
      // 即使API遗留cookie含旧来源，明确none也不得使它复活。
      const stale = Buffer.from(JSON.stringify({ first: { utm_source: 'stale-api-cookie' } })).toString('base64url')
      const res = await f.request(`callback?state=${start.state}&code=actual-code`, start.cookie + `; vt_attr=${stale}`)
      expect(res.status).toBe(302); expect(res.headers.get('location')).toBe('https://website.example/dashboard')
      expect(res.headers.getSetCookie().some(value => value.startsWith('oauth_attr=;'))).toBe(true)
      expect(await f.database.query('SELECT signup_source,signup_medium,signup_campaign FROM users WHERE google_sub=?'.replace('?', backend === 'd1' ? '?' : '$1'), ['google-user']))
        .toEqual([{ signup_source: allowed ? 'oauth-first' : 'direct', signup_medium: allowed ? 'email' : 'none', signup_campaign: allowed ? 'original' : null }])
    } finally { await f.close() }
  })
}
