import { Hono } from 'hono'
import { expect, it } from 'vitest'
import { endSession, loadSessionUser, startSession, upsertUser } from '../../src/server/platform/workers-auth'
import { getAuthDeps } from '../../src/server/platform/workers-auth'
import type { AuthenticationDependencies } from '../../src/server/auth-dependencies'
import { createD1AccountDeletionStore } from '../../src/server/platform/database/d1-account-deletion-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness } from './business-harness'

const profile = { email: 'login@example.com', name: 'Login', picture: null, googleSub: 'sub', country: null, locale: null }

it('默认D1会话加载不依赖注册管理员配置，数据库故障仍保留原错', async () => {
  const h = await createBusinessHarness('d1')
  try {
    await h.seed({ userId: 'owner', orderId: 'order', generationId: 'generation' })
    const token = 'default-session-token'
    await createD1SessionStore(h.d1!).create({ id: await sha256Hex(token), userId: 'owner',
      createdAt: new Date().toISOString(), expiresAt: '2099-01-01T00:00:00.000Z', userAgent: null, ip: null })
    const app = new Hono<AppContext>()
    let original: unknown
    app.onError((error, c) => { original = error; return c.json({ error: 'unavailable' }, 500) })
    app.get('/load', async c => c.json({ user: await loadSessionUser(c) }))
    // 会话请求无需注册设置、KV 或 ADMIN_EMAILS；这里保留真实 D1 句柄。
    const env = { DB: h.d1!, APP_ENV: 'development' } as Env
    const request = () => app.request('http://localhost/load', { headers: { cookie: `sid=${token}` } }, env)
    expect(await (await request()).json()).toMatchObject({ user: { id: 'owner' } })
    const failure = new Error('Session database disconnected', { cause: new Error('Driver closed') })
    env.DB = new Proxy(h.d1!, { get(target, key) {
      if (key === 'prepare') return () => { throw failure }
      return Reflect.get(target, key)
    } })
    expect((await request()).status).toBe(500)
    expect(original).toBe(failure)
  } finally { await h.close() }
})

it('旧startSession入口在upsert后注销完成，不得再为deleted账号建立会话或Cookie', async () => {
  const h = await createBusinessHarness('d1')
  try {
    const env = { DB: h.d1!, KV: h.kv, ADMIN_EMAILS: '', SESSION_SECRET: 'secret', APP_ENV: 'development' } as unknown as Env
    const user = await upsertUser(env, profile)
    const deletion = createD1AccountDeletionStore(h.d1!)
    const expected = await deletion.preflight(user.id)
    await deletion.commit({ expected, emailHash: 'deleted-hash', now: new Date().toISOString() })
    const app = new Hono<AppContext>()
    app.onError((error, c) => c.json({ error: error instanceof ApiError ? error.code : 'unknown' }, 403))
    app.post('/start', async c => { await startSession(c, user.id); return c.json({ ok: true }) })
    const response = await app.request('http://localhost/start', { method: 'POST' }, env)
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'account_disabled' })
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(await h.database.query('SELECT * FROM sessions')).toEqual([])
  } finally { await h.close() }
})

/** HTTP 层只提供 Cookie 配置，数据库能力由外层 middleware 注入真实原生实现。 */
async function setup(backend: 'd1' | 'postgres') {
  const h = await createBusinessHarness(backend)
  let reads = 0
  let bonus = 7
  let original: unknown
  const dependencies: AuthenticationDependencies = {
    sessions: backend === 'd1' ? createD1SessionStore(h.d1!) : createPostgresSessionStore(h.pool!),
    signup: backend === 'd1' ? createD1SignupStore(h.d1!) : createPostgresSignupStore(h.pool!),
    async readLoginSettings() {
      reads++
      return { signupBonusCredits: bonus, signupBonusValidDays: 2, referralRewardCredits: 5 }
    },
    adminEmails: ['login@example.com'], sessionSecret: 'secret',
  }
  const routes = new Hono<AppContext>()
  routes.onError((error, c) => {
    original = error
    return c.json({ error: error instanceof ApiError ? error.code : 'unknown' }, error instanceof ApiError ? error.status as 403 : 500)
  })
  routes.post('/signup', async c => {
    const deps = getAuthDeps(c)
    const settings = await deps.readLoginSettings()
    const user = await upsertUser({ store: deps.signup, ...settings, adminEmails: deps.adminEmails, sessionSecret: deps.sessionSecret },
      { ...profile, email: c.req.query('email') ?? profile.email, googleSub: c.req.query('sub') ?? profile.googleSub })
    return c.json({ id: user.id, credits: user.credits })
  })
  routes.post('/start/:id', async c => { await startSession(c, c.req.param('id')); return c.json({ ok: true }) })
  routes.get('/load', async c => c.json({ user: await loadSessionUser(c) }))
  routes.post('/end', async c => { await endSession(c); return c.json({ ok: true }) })
  const host = new Hono<AppContext>()
  host.use('*', async (c, next) => { c.set('authentication', dependencies); await next() })
  host.route('/', routes)
  // 此配置不含 DB，也没有以 D1 接口包装 PostgreSQL。
  const env = { APP_ENV: 'staging' } as Env
  const request = (path: string, method = 'GET', cookie = '', headers = {}) => host.request(`https://example.com${path}`,
    { method, headers: { cookie, ...headers } }, env)
  return { ...h, dependencies, request, reads: () => reads, setBonus(value: number) { bonus = value }, original: () => original }
}

for (const backend of ['d1', 'postgres'] as const) {
  it(`${backend} HTTP上下文创建、读取和撤销真实会话，保留哈希、30天、Secure与metadata`, async () => {
    const h = await setup(backend)
    try {
      const registered = await h.request('/signup', 'POST')
      const user = await registered.json() as { id: string }
      const before = Date.now()
      const response = await h.request(`/start/${user.id}`, 'POST', '', { 'user-agent': 'x'.repeat(310), 'cf-connecting-ip': '192.0.2.1' })
      expect(response.status).toBe(200)
      const cookie = response.headers.get('set-cookie')!
      expect(cookie).toMatch(/^__Host-sid=/)
      for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']) expect(cookie).toContain(flag)
      const token = cookie.split(';')[0].split('=')[1]
      const row = await h.database.first<{ id: string; expires_at: string; created_at: string; user_agent: string; ip: string }>('SELECT * FROM sessions')
      expect(row).toMatchObject({ id: await sha256Hex(token), user_agent: 'x'.repeat(300), ip: '192.0.2.1' })
      expect(Date.parse(row!.expires_at) - before).toBeGreaterThanOrEqual(30 * 86400_000)
      expect(Date.parse(row!.expires_at) - Date.parse(row!.created_at)).toBeCloseTo(30 * 86400_000, -3)
      expect(await (await h.request('/load', 'GET', cookie)).json()).toMatchObject({ user: { id: user.id, role: 'admin' } })
      const ended = await h.request('/end', 'POST', cookie)
      expect(ended.headers.get('set-cookie')).toContain('Max-Age=0')
      expect(await h.database.query('SELECT * FROM sessions')).toEqual([])
      expect(await (await h.request('/load', 'GET', cookie)).json()).toEqual({ user: null })
      await h.database.execute("UPDATE users SET status='banned'")
      const rejected = await h.request(`/start/${user.id}`, 'POST')
      expect(rejected.status).toBe(403)
      expect(await rejected.json()).toEqual({ error: 'account_disabled' })
      expect(rejected.headers.get('set-cookie')).toBeNull()
      expect(h.reads()).toBe(1)
    } finally { await h.close() }
  })

  it(`${backend} 每次登录读取当前注册配置，解析与会话操作不读配置`, async () => {
    const h = await setup(backend)
    try {
      expect(await (await h.request('/load')).json()).toEqual({ user: null })
      expect(h.reads()).toBe(0)
      expect(await (await h.request('/signup', 'POST')).json()).toMatchObject({ credits: 7 })
      h.setBonus(13)
      expect(await (await h.request('/signup?email=second@example.com&sub=second', 'POST')).json()).toMatchObject({ credits: 13 })
      expect(h.reads()).toBe(2)
      expect(await h.database.query('SELECT delta FROM credit_ledger ORDER BY delta')).toEqual([{ delta: 7 }, { delta: 13 }])
    } finally { await h.close() }
  })

  it(`${backend} 会话能力失败保留原错，create失败不发Cookie，load失败不转匿名`, async () => {
    const h = await setup(backend)
    try {
      const failure = new Error('Session dependency failed', { cause: new Error('Connection closed') })
      h.dependencies.readLoginSettings = async () => { throw new Error('Session must not read settings') }
      for (const method of ['create', 'load', 'revoke'] as const) {
        h.dependencies.sessions[method] = async () => { throw failure }
        const response = await h.request(method === 'create' ? '/start/absent' : method === 'load' ? '/load' : '/end',
          method === 'load' ? 'GET' : 'POST', '__Host-sid=raw-token')
        expect(response.status).toBe(500)
        expect(h.original()).toBe(failure)
        expect(response.headers.get('set-cookie')).toBeNull()
      }
      expect(h.reads()).toBe(0)
    } finally { await h.close() }
  })
}
