import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createGoogleOneTapRoutes } from '../../src/server/routes/auth-login'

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
    const limitKeys: string[] = [], errors: unknown[] = []
    const observedSignup = { signup: async (...args: Parameters<typeof signup.signup>) => {
      try { return await signup.signup(...args) } catch (error) { errors.push(error); throw error }
    } }
    const patch = (value: unknown) => save.save({ adminId: 'admin', patch: value, now: new Date().toISOString() })
    await patch({ signupBonusCredits: 7, signupBonusValidDays: 2 })
    const host = new Hono<AppContext>()
    host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
      (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
    host.route('/api/auth', createGoogleOneTapRoutes<AppContext>({ authentication: { signup: observedSignup, sessions, adminEmails: [],
      readLoginSettings: () => { reads++; return getSettings({ store, cache: { get: async key => cache.get(key) ?? null,
        put: async (key, value) => { cache.set(key, value) }, delete: async key => { cache.delete(key) } } }) } },
      clientId: configured ? clientId : null, secureCookie,
      issuance: { sessions, cookieName: secureCookie ? '__Host-sid' : 'sid', secureCookie },
      trustedMetadata: request => metadata.get(request) ?? { clientIp: null, country: null },
      limiter: { limit: async key => { limitKeys.push(key); if (dependencyError) throw dependencyError; return { success: allowed } } } }))
    const request = (path: string, body?: unknown, cookie = '', trusted: { clientIp: string | null; country: string | null } = { clientIp: null, country: null }) => {
      const req = new Request(`https://localhost/api/auth/google/${path}`, { method: body === undefined ? 'GET' : 'POST',
        body: body === undefined ? undefined : JSON.stringify(body), headers: { cookie, 'content-type': 'application/json',
          'cf-connecting-ip': '198.51.100.9', 'cf-ipcountry': 'US' } })
      metadata.set(req, trusted); return host.fetch(req)
    }
    const snapshot = async (): Promise<Record<string, Record<string, unknown>[]>> => ({ ...await recoveryStoreSnapshot(h),
      generation_submissions: await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage') })
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      expect(String(input)).toBe('https://www.googleapis.com/oauth2/v3/certs')
      return Response.json({ keys: [{ ...jwk, kid: 'fixture' }] })
    })
    return { ...h, sessions, request, patch, snapshot, fetch, limitKeys, errors, reads: () => reads, caught: () => caught,
      reject: () => { allowed = false }, failLimit: (error: Error) => { dependencyError = error } }
  } catch (error) { await h.close(); throw error }
}

for (const backend of ['d1', 'postgres'] as const) describe(`${backend}原生Google One Tap HTTP`, () => {
  it.each([false, true])('secure=%s真实nonce/签名/注册/会话及每请求可信metadata，配置版本可更新', async secure => {
    const f = await setup(backend, secure)
    try {
      const nonceRes = await f.request('nonce'), body: unknown = await nonceRes.json()
      if (!body || typeof body !== 'object' || !('nonce' in body) || typeof body.nonce !== 'string') throw new Error('Missing nonce')
      const nonce = body.nonce
      expect(nonceRes.status).toBe(200); expect(nonce).toMatch(/^[\w-]{24}$/)
      expect(nonceRes.headers.get('cache-control')).toBe('no-store')
      const nc = nonceRes.headers.get('set-cookie')!
      for (const part of ['g_nonce=', 'HttpOnly', 'SameSite=Strict', 'Path=/api/auth/google', 'Max-Age=600']) expect(nc).toContain(part)
      expect(/; Secure(?:;|$)/i.test(nc)).toBe(secure)
      const res = await f.request('one-tap', { credential: await token(nonce) }, `g_nonce=${nonce}`)
      expect(res.status).toBe(200); expect(await res.json()).toMatchObject({ user: { email: 'google@example.com', credits: 7 } })
      expect(res.headers.get('set-cookie')).toContain('g_nonce=;')
      const name = secure ? '__Host-sid' : 'sid', header = res.headers.get('set-cookie')!
      const sessionCookie = header.split(',').map(part => part.trim()).find(part => part.startsWith(`${name}=`))!.split(';')[0]!
      expect((await readSessionUser(new Request('https://localhost', { headers: { cookie: sessionCookie } }), { sessions: f.sessions, cookieName: name }))?.email).toBe('google@example.com')
      expect(await f.database.query('SELECT ip FROM sessions')).toEqual([{ ip: null }])
      expect(await f.database.query("SELECT country FROM users WHERE email='google@example.com'")).toEqual([{ country: null }])
      await f.patch({ signupBonusCredits: 11 })
      const next = await f.request('one-tap', { credential: await token('next', { sub: 'second', email: 'next@example.com' }) }, 'g_nonce=next', { clientIp: '203.0.113.2', country: 'NZ' })
      expect(next.status).toBe(200); expect(await next.json()).toMatchObject({ user: { credits: 11 } })
      expect(f.limitKeys).toEqual(['local', '203.0.113.2']); expect(f.reads()).toBe(2)
      expect(await f.database.query("SELECT country FROM users WHERE email='next@example.com'")).toEqual([{ country: 'NZ' }])
      expect(await f.database.query("SELECT ip FROM sessions WHERE ip IS NOT NULL")).toEqual([{ ip: '203.0.113.2' }])
    } finally { await f.close() }
  })
  it.each(['aud', 'iss', 'exp', 'nonce', 'signature'])('%s错误经真实验证拒绝，清nonce但十八表零写', async kind => {
    const f = await setup(backend)
    try {
      const claims: Record<string, unknown> = kind === 'aud' ? { aud: 'other' } : kind === 'iss' ? { iss: 'https://evil.example' }
        : kind === 'exp' ? { exp: 1 } : kind === 'nonce' ? { nonce: 'wrong' } : {}
      let credential = await token('nonce', claims)
      if (kind === 'signature') {
        const parts = credential.split('.')
        parts[2] = `${parts[2]![0] === 'A' ? 'B' : 'A'}${parts[2]!.slice(1)}`; credential = parts.join('.')
      }
      const before = await f.snapshot(), res = await f.request('one-tap', { credential }, 'g_nonce=nonce')
      expect(res.status).toBe(401); expect(res.headers.get('set-cookie')).toContain('g_nonce=;')
      expect(res.headers.get('set-cookie')).not.toMatch(/(?:^|, )sid=/)
      expect(f.reads()).toBe(0); expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it('无Google配置及缺credential保原拒绝时序，不清nonce不读库', async () => {
    const f = await setup(backend, false, false)
    try {
      const before = await f.snapshot()
      expect((await f.request('nonce')).status).toBe(503)
      const res = await f.request('one-tap', {}, 'g_nonce=nonce')
      expect(res.status).toBe(503); expect(res.headers.get('set-cookie')).toBeNull()
      expect(f.fetch).not.toHaveBeenCalled(); expect(f.reads()).toBe(0); expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it('配置存在但缺credential先400，不清nonce不请求JWKS或设置', async () => {
    const f = await setup(backend)
    try {
      const before = await f.snapshot(), res = await f.request('one-tap', {}, 'g_nonce=nonce')
      expect(res.status).toBe(400); expect(res.headers.get('set-cookie')).toBeNull()
      expect(f.fetch).not.toHaveBeenCalled(); expect(f.reads()).toBe(0); expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it('真实签名通过后注册CHECK原Error不变，十八表回滚且只清nonce', async () => {
    const f = await setup(backend)
    try {
      await f.database.execute('CREATE TABLE tap_guard(ok INTEGER CONSTRAINT google_tap_check CHECK(ok=1))')
      if (f.d1) await f.database.execute('CREATE TRIGGER tap_guard AFTER INSERT ON users BEGIN INSERT INTO tap_guard VALUES(0); END')
      else {
        await f.database.execute('CREATE FUNCTION tap_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO tap_guard VALUES(0); RETURN NEW; END $$')
        await f.database.execute('CREATE TRIGGER tap_guard AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION tap_guard()')
      }
      const before = await f.snapshot(), res = await f.request('one-tap', { credential: await token('nonce') }, 'g_nonce=nonce')
      expect(res.status).toBe(500); expect(res.headers.get('set-cookie')).toContain('g_nonce=;')
      expect(res.headers.get('set-cookie')).not.toMatch(/(?:^|, )sid=/)
      expect(f.errors).toHaveLength(1); expect(f.caught()).toBe(f.errors[0])
      const error = f.caught()
      expect(error instanceof Error ? error.message : '').toContain('google_tap_check')
      expect(error instanceof Error ? error.stack : undefined).toBeTruthy()
      expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it('限流拒绝429及原依赖Error保持身份/stack，不清cookie不写库', async () => {
    const f = await setup(backend)
    try {
      const before = await f.snapshot()
      f.reject(); expect((await f.request('one-tap', {}, 'g_nonce=nonce')).status).toBe(429)
      const error = new Error('isolated limiter failure'), stack = error.stack
      f.failLimit(error)
      const res = await f.request('one-tap', {}, 'g_nonce=nonce')
      expect(res.status).toBe(500); expect(f.caught()).toBe(error); expect(error.stack).toBe(stack)
      expect(res.headers.get('set-cookie')).toBeNull(); expect(f.fetch).not.toHaveBeenCalled()
      expect(f.reads()).toBe(0); expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
})
