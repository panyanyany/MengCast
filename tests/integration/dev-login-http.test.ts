import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { createDevLoginRoutes } from '../../src/server/routes/auth-login'

import { readSessionUser } from '../../src/server/accounts/session-request'
import { upsertUser } from '../../src/server/auth'
import { ensureReferralCode } from '../../src/server/referrals'
import { getSettings } from '../../src/server/settings'
import { createD1SettingsStore, createPostgresSettingsStore } from '../../src/server/platform/database/settings-store'
import { createD1SettingsSaveStore } from '../../src/server/platform/database/d1-settings-save-store'
import { createPostgresSettingsSaveStore } from '../../src/server/platform/database/postgres-settings-save-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import { createD1ReferralQueryStore, createPostgresReferralQueryStore } from '../../src/server/platform/database/referral-query-store'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

/** 无Env宿主真实组装设置版本、账户注册、邀请认领与会话存储。 */
async function setup(backend: BusinessBackend, production = false, secure = false, clientIp: string | null = null) {
  const h = await createBusinessHarness(backend)
  try {
    await h.database.execute("INSERT INTO users(id,email,role,created_at) VALUES('admin','admin@example.com','admin','old')")
    const nativeSignup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
    const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
    const store = h.d1 ? createD1SettingsStore(h.d1) : createPostgresSettingsStore(h.pool!)
    const save = h.d1 ? createD1SettingsSaveStore(h.d1) : createPostgresSettingsSaveStore(h.pool!)
    const cache = new Map<string, string>(), errors: unknown[] = []
    let settingsReads = 0, caught: unknown
    const authentication = { sessions, signup: { signup: async (...args: Parameters<typeof nativeSignup.signup>) => {
      try { return await nativeSignup.signup(...args) } catch (error) { errors.push(error); throw error }
    } }, adminEmails: [], sessionSecret: 'isolated-login-secret', readLoginSettings: async () => {
      settingsReads++
      return getSettings({ store, cache: { get: async key => cache.get(key) ?? null,
        put: async (key, value) => { cache.set(key, value) }, delete: async key => { cache.delete(key) } } })
    } }
    const patch = (value: unknown) => save.save({ adminId: 'admin', patch: value, now: new Date().toISOString() })
    await patch({ signupBonusCredits: 7, signupBonusValidDays: 2, referralRewardCredits: 3 })
    const inviter = await upsertUser({ ...await authentication.readLoginSettings(), store: nativeSignup,
      adminEmails: [], sessionSecret: authentication.sessionSecret }, { email: 'inviter@example.com', name: null,
      picture: null, googleSub: null, country: null, locale: null })
    const code = await ensureReferralCode(h.d1 ? createD1ReferralQueryStore(h.d1) : createPostgresReferralQueryStore(h.pool!), inviter.id)
    settingsReads = 0
    const trusted = new WeakMap<Request, { clientIp: string | null; country: string | null }>()
    const metadataReads = new WeakMap<Request, number>()
    let totalMetadataReads = 0
    const host = new Hono<AppContext>()
    host.use('*', async (c, next) => {
      Object.defineProperty(c, 'env', { get() { throw new Error('Native login must not read Env') } })
      await next()
    })
    host.onError(error => { caught = error; return Response.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
      { status: error instanceof ApiError ? error.status : 500 }) })
    host.route('/api/auth', createDevLoginRoutes<AppContext>({ authentication, production, trustedMetadata(request) {
      totalMetadataReads++
      metadataReads.set(request, (metadataReads.get(request) ?? 0) + 1)
      return trusted.get(request) ?? { clientIp, country: null }
    },
      issuance: { sessions, cookieName: secure ? '__Host-sid' : 'sid', secureCookie: secure } }))
    const request = (email = 'new@example.com', headers: Record<string, string> = {}, origin = 'http://localhost', body?: string) =>
      host.request(`${origin}/api/auth/dev-login`, { method: 'POST', body: body ?? JSON.stringify({ email }),
        headers: { 'content-type': 'application/json', 'cf-ipcountry': 'US', 'cf-connecting-ip': '198.51.100.4', ...headers } })
    const snapshot = async (): Promise<Record<string, Record<string, unknown>[]>> => ({ ...await recoveryStoreSnapshot(h),
      generation_submissions: await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage') })
    const dispatch = (request: Request, metadata: { clientIp: string | null; country: string | null }) => {
      trusted.set(request, metadata)
      return host.fetch(request)
    }
    return { ...h, sessions, request, dispatch, metadataReads: (request: Request) => metadataReads.get(request) ?? 0,
      totalMetadataReads: () => totalMetadataReads, patch, code, inviter, errors, snapshot, caught: () => caught, settingsReads: () => settingsReads }
  } catch (error) { await h.close(); throw error }
}

for (const backend of ['d1', 'postgres'] as const) describe(`${backend}原生开发登录真实HTTP`, () => {
  it.each([false, true])('secure=%s真实注册/邀请/赠送/签发，显式null不信伪CF且既有用户不重复赠送', async secure => {
    const f = await setup(backend, false, secure)
    try {
      const res = await f.request('new@example.com', { cookie: `vt_ref=${f.code}` })
      expect(res.status).toBe(200); expect(f.settingsReads()).toBe(1)
      const body = await res.json() as { user: { id: string; email: string; credits: number } }, cookies = res.headers.get('set-cookie')!
      expect(body.user).toMatchObject({ email: 'new@example.com', credits: 7 })
      expect(body.user).not.toHaveProperty('googleSub'); expect(body.user).not.toHaveProperty('country')
      const name = secure ? '__Host-sid' : 'sid'
      expect(cookies).toContain(`${name}=`); expect(cookies).toContain('HttpOnly'); expect(cookies).toContain('SameSite=Lax')
      expect(/; Secure(?:;|,|$)/i.test(cookies)).toBe(secure)
      const sessionCookie = cookies.split(',').map(part => part.trim()).find(part => part.startsWith(`${name}=`))!
      expect((await readSessionUser(new Request('http://localhost', { headers: { cookie: sessionCookie.split(';')[0]! } }),
        { sessions: f.sessions, cookieName: name }))?.id).toBe(body.user.id)
      expect(await f.database.query('SELECT country FROM users WHERE email=\'new@example.com\'')).toEqual([{ country: null }])
      expect(await f.database.query('SELECT ip_hash,status FROM referrals')).toEqual([{ ip_hash: null, status: 'pending' }])
      expect(await f.database.query('SELECT ip FROM sessions')).toEqual([{ ip: null }])
      expect((await f.request()).status).toBe(200)
      expect(await f.database.query("SELECT delta FROM credit_ledger WHERE reason='signup_bonus' ORDER BY user_id")).toEqual([{ delta: 7 }, { delta: 7 }])
      await f.patch({ signupBonusCredits: 11, referralRewardCredits: 0 })
      const next = await f.request('next@example.com', { cookie: `vt_ref=${f.code}` })
      expect(next.status).toBe(200); expect(await next.json()).toMatchObject({ user: { credits: 11 } })
      expect(await f.database.query('SELECT * FROM referrals')).toHaveLength(1)
    } finally { await f.close() }
  })
  it.each([true, false])('production=%s生产或非回环/代理入口先404且十八表零写，不读设置', async production => {
    const f = await setup(backend, production)
    try {
      const before = await f.snapshot()
      const cases: Array<[Record<string, string>, string]> = production ? [[{}, 'http://localhost']] : [
        [{}, 'https://public.example.com'], [{ forwarded: 'for=127.0.0.1' }, 'http://localhost'],
        [{ 'x-forwarded-for': '127.0.0.1' }, 'http://localhost'],
      ]
      for (const [headers, origin] of cases) expect((await f.request('', headers, origin, 'invalid-json')).status).toBe(404)
      expect(f.settingsReads()).toBe(0); expect(await f.snapshot()).toEqual(before)
      if (production) expect(f.totalMetadataReads()).toBe(0)
    } finally { await f.close() }
  })
  it('可信连接来源非loopback先404，不采客户端伪造loopback地址', async () => {
    const f = await setup(backend, false, false, '198.51.100.8')
    try {
      const before = await f.snapshot()
      expect((await f.request('', { 'cf-connecting-ip': '127.0.0.1' }, 'http://localhost', 'invalid-json')).status).toBe(404)
      expect(f.settingsReads()).toBe(0); expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it('同router两个实际Request隔离可信IP/country，远端零写，本机真实注册签发与邀请', async () => {
    const f = await setup(backend)
    try {
      const local = new Request('http://localhost/api/auth/dev-login', { method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `vt_ref=${f.code}`, 'cf-connecting-ip': '198.51.100.99', 'cf-ipcountry': 'US' },
        body: JSON.stringify({ email: 'trusted-local@example.com' }) })
      const remote = new Request('http://localhost/api/auth/dev-login', { method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '127.0.0.1', 'cf-ipcountry': 'US' },
        body: JSON.stringify({ email: 'trusted-remote@example.com' }) })
      const before = await f.snapshot()
      const denied = await f.dispatch(remote, { clientIp: '198.51.100.8', country: 'CA' })
      expect(denied.status).toBe(404); expect(await denied.json()).toEqual({ error: 'not_found' })
      expect(denied.headers.get('set-cookie')).toBeNull()
      expect(f.settingsReads()).toBe(0); expect(await f.snapshot()).toEqual(before)
      const response = await f.dispatch(local, { clientIp: '127.0.0.1', country: 'NZ' })
      expect(response.status).toBe(200)
      const body = await response.json() as { user: { id: string; email: string; credits: number } }
      expect(body.user).toMatchObject({ email: 'trusted-local@example.com', credits: 7 })
      expect(f.settingsReads()).toBe(1)
      expect(f.metadataReads(local)).toBe(1); expect(f.metadataReads(remote)).toBe(1)
      expect(await f.database.query("SELECT email,country FROM users WHERE email LIKE 'trusted-%' ORDER BY email"))
        .toEqual([{ email: 'trusted-local@example.com', country: 'NZ' }])
      expect(await f.database.query('SELECT ip,user_id FROM sessions')).toEqual([{ ip: '127.0.0.1', user_id: body.user.id }])
      expect(await f.database.query('SELECT ip_hash,status FROM referrals')).toEqual([{
        ip_hash: (await sha256Hex('referral-ip:isolated-login-secret:127.0.0.1')).slice(0, 32), status: 'pending',
      }])
      expect(await f.read({ userId: body.user.id, orderId: 'missing', generationId: 'missing' }))
        .toMatchObject({ balance: 7, ledger: 7, grants: 7 })
      const cookie = response.headers.get('set-cookie')!.split(',').map(part => part.trim()).find(part => part.startsWith('sid='))!.split(';')[0]!
      expect((await readSessionUser(new Request('http://localhost', { headers: { cookie } }),
        { sessions: f.sessions, cookieName: 'sid' }))?.id).toBe(body.user.id)
    } finally { await f.close() }
  })
  it('非法输入及禁用身份保原业务拒绝，不签session且不重复赠送', async () => {
    const f = await setup(backend)
    try {
      expect((await f.request('', {}, 'http://localhost', 'invalid-json')).status).toBe(400)
      expect((await f.request('bad')).status).toBe(400); expect(f.settingsReads()).toBe(0)
      expect((await f.request()).status).toBe(200)
      await f.database.execute("UPDATE users SET status='banned' WHERE email='new@example.com'")
      const before = await f.snapshot(), res = await f.request()
      expect(res.status).toBe(403); expect(res.headers.get('set-cookie')).toBeNull()
      expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it('真实注册触发器故障保原Error/stack，十八表回滚且不签session', async () => {
    const f = await setup(backend)
    try {
      await f.database.execute('CREATE TABLE login_guard(ok INTEGER CONSTRAINT dev_login_check CHECK(ok=1))')
      if (f.d1) await f.database.execute('CREATE TRIGGER login_guard AFTER INSERT ON users BEGIN INSERT INTO login_guard VALUES(0); END')
      else {
        await f.database.execute('CREATE FUNCTION login_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO login_guard VALUES(0); RETURN NEW; END $$')
        await f.database.execute('CREATE TRIGGER login_guard AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION login_guard()')
      }
      const before = await f.snapshot(), res = await f.request()
      expect(res.status).toBe(500); expect(res.headers.get('set-cookie')).toBeNull()
      expect(f.errors).toHaveLength(1); expect(f.caught()).toBe(f.errors[0])
      const error = f.caught()
      expect(error instanceof Error ? error.message : '').toContain('dev_login_check')
      expect(error instanceof Error ? error.stack : undefined).toBeTruthy()
      expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
})
