import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createProbeAdminRoutes, registerProbeAdminRoutes, PROBE_TARGETS, type ProbeDependencies } from '../../src/server/probes'
import { registerWorkersProbeAdminRoutes } from '../../src/server/platform/workers-probes'
import { createD1AdminAuditStore, createPostgresAdminAuditStore } from '../../src/server/platform/database/admin-audit-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import { createD1SettingsStore, createPostgresSettingsStore } from '../../src/server/platform/database/settings-store'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import { getSettings } from '../../src/server/settings'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const origin = 'http://localhost'
afterEach(() => vi.restoreAllMocks())
/** 原生会话与独立审计；受控对象/缓存/发送能力不代表真实S3、Redis或邮件联调。 */
async function setup(backend: BusinessBackend, mode: 'native' | 'register' | 'workers' = 'native') {
  const h = await createBusinessHarness(backend)
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  await h.database.execute("INSERT INTO users(id,email,role,created_at) VALUES ('admin','admin@example.com','admin','2026'),('member','member@example.com','user','2026')")
  for (const userId of ['admin', 'member']) await sessions.create({ id: await sha256Hex(userId), userId, expiresAt: '2099', createdAt: '2026', userAgent: null, ip: null })
  const objects = new Map<string,string>(), values = new Map<string,string>(), sent: string[] = [], operations: string[] = []
  let caught: unknown, original: unknown, stack: string | undefined
  const storage = { put: vi.fn(async (key: string, body: string) => { operations.push('put'); objects.set(key, body) }),
    head: vi.fn(async (key: string) => objects.has(key) ? {} : null), delete: vi.fn(async (key: string) => { objects.delete(key) }) }
  const cache = { get: async (key: string) => values.get(key) ?? null, put: async (key: string, value: string, _ttl: number) => { operations.push('cache'); values.set(key,value) }, delete: async (key: string) => { values.delete(key) } }
  const send = vi.fn(async (message: { to: string }) => { sent.push(message.to); return { messageId: 'probe-message' } })
  const settings = h.d1 ? createD1SettingsStore(h.d1) : createPostgresSettingsStore(h.pool!)
  const probe: ProbeDependencies = { storage, cache, email: () => ({ mailer: { send }, from: { email: 'from@example.com', name: 'Fixture' }, siteUrl: origin, provider: 'resend' }),
    paymentOverride: async () => { operations.push('settings'); try { return (await getSettings({ store: settings, cache })).paymentProvider } catch (error) { original = error; stack = error instanceof Error ? error.stack : undefined; throw error } },
    providers: { payment: async () => { operations.push('payment'); return { status: 'warn', message: 'payment warning' } },
      video: async () => { operations.push('video'); return { status: 'ok', message: 'video reachable' } }, moderation: async () => { operations.push('moderation'); return { status: 'skipped', message: 'disabled' } } },
    labels: { storage: 'fixture-object', kv: 'fixture-cache', email: 'fixture-mail', payment: 'fixture-payment', video: 'fixture-video', moderation: 'fixture-moderation' }, secrets: { API_KEY: 'fixture-secret-token' } }
  const realAudit = h.d1 ? createD1AdminAuditStore(h.d1) : createPostgresAdminAuditStore(h.pool!)
  const audit = { async append(command: Parameters<typeof realAudit.append>[0]) { operations.push('audit'); try { await realAudit.append(command) } catch (error) { original = error; stack = error instanceof Error ? error.stack : undefined; throw error } } }
  const host = new Hono<AppContext>()
  host.onError((error,c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' }, (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  host.use('*', async (c,next) => {
    c.set('authentication', { sessions, signup, adminEmails: [], readLoginSettings: async () => ({ signupBonusCredits: 0, signupBonusValidDays: 0, referralRewardCredits: 0 }) })
    // 独立宿主origin检查不冒称完整app内联CSRF中间件覆盖。
    if (c.req.method === 'POST' && c.req.header('origin') !== origin) throw new ApiError(403,'bad_origin')
    c.set('user',await loadSessionUser(c)); await next()
  })
  const routes = new Hono<AppContext>()
  if (mode === 'workers') registerWorkersProbeAdminRoutes(routes)
  else if (mode === 'register') registerProbeAdminRoutes(routes,{ probe,audit })
  host.route('/admin',mode === 'native' ? createProbeAdminRoutes<AppContext>({ probe,audit }) : routes)
  const request = (target = 'storage', user = 'admin', method = 'POST', requestOrigin = origin) => host.request(`${origin}/admin/probes/${encodeURIComponent(target)}`, {
    method, headers: { origin: requestOrigin, cookie: user ? `sid=${user}` : '' },
  }, (mode === 'workers' ? { APP_ENV: 'development', DB: h.d1, MEDIA: storage, KV: { ...cache, put: (key: string,value: string) => cache.put(key,value,60) }, EMAIL: { send }, EMAIL_FROM: 'from@example.com', SITE_URL: origin, PAYMENT_PROVIDER: 'mock', VIDEO_PROVIDER: 'mock', MODERATION_PROVIDER: 'none' } : {}) as unknown as Env)
  return { ...h, request, probe, storage, operations, objects, values, sent, send, error: () => ({ caught,original,stack }), audits: () => h.database.query<Record<string,unknown>>('SELECT * FROM admin_audit ORDER BY target_id') }
}
for (const backend of ['d1','postgres'] as const) describe(`${backend}原生探测HTTP`, () => {
  it('匿名401/普通403先于未知目标与能力；真实会话角色撤销即时拒绝，宿主origin拒绝无副作用', async () => {
    const h = await setup(backend)
    try {
      h.storage.put.mockRejectedValue(new Error('must not run'))
      expect((await h.request('unknown','')).status).toBe(401); expect((await h.request('storage','member')).status).toBe(403)
      expect((await h.request('storage','admin','POST','https://evil.example')).status).toBe(403)
      await h.database.execute("UPDATE users SET role='user' WHERE id='admin'")
      expect((await h.request()).status).toBe(403)
      expect(h.operations).toEqual([]); expect(await h.audits()).toEqual([]); expect(h.sent).toEqual([])
    } finally { await h.close() }
  })
  it('管理员未知目标404且不运行任何能力；未注册方法404', async () => {
    const h = await setup(backend)
    try {
      for (const target of ['unknown',"x' OR 1=1--"]) { const response = await h.request(target); expect(response.status).toBe(404); expect(await response.json()).toEqual({ error: 'not_found' }) }
      expect((await h.request('storage','admin','GET')).status).toBe(404); expect(h.operations).toEqual([]); expect(await h.audits()).toEqual([])
    } finally { await h.close() }
  })
  it('六目标共用真实runner，响应含脱敏状态/ms，实际发送清理及每动作独立审计', async () => {
    const h = await setup(backend)
    try {
      for (const target of PROBE_TARGETS) {
        const response = await h.request(target); expect(response.status).toBe(200)
        const result = await response.json() as Record<string,unknown>
        expect(result).toEqual({ target,provider: h.probe.labels[target],status: target === 'payment' ? 'warn' : target === 'moderation' ? 'skipped' : 'ok',message: expect.any(String),ms: expect.any(Number) })
      }
      expect(h.objects.size).toBe(0); expect([...h.values.keys()].filter(key => key.startsWith('probe:'))).toEqual([]); expect(h.sent).toEqual(['admin@example.com'])
      const audits = await h.audits(); expect(audits).toHaveLength(6)
      for (const row of audits) { const target = row.target_id as keyof typeof h.probe.labels
        expect(row).toMatchObject({ id: expect.stringMatching(/^aud_/),admin_user_id: 'admin',action: 'probe.run',target_type: 'probe',created_at: expect.any(String) })
        expect(JSON.parse(String(row.detail))).toEqual({ provider: h.probe.labels[target],status: target === 'payment' ? 'warn' : target === 'moderation' ? 'skipped' : 'ok' })
      }
    } finally { await h.close() }
  })
  it('受控探测失败仍200并审计fail，密钥不进入响应或审计', async () => {
    const h = await setup(backend,'register')
    try {
      h.storage.put.mockRejectedValue(new Error('unavailable fixture-secret-token'))
      const response = await h.request(); expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ status: 'fail',message: 'unavailable ***' })
      expect(await h.audits()).toEqual([expect.objectContaining({ detail: '{"provider":"fixture-object","status":"fail"}' })]); expect(h.objects.size).toBe(0)
    } finally { await h.close() }
  })
  it('支付配置真实数据库故障仍在runner try外原对象500，不运行支付或审计', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE settings_state RENAME TO unavailable_settings_state')
      expect((await h.request('payment')).status).toBe(500); expect(h.error().caught).toBeInstanceOf(Error); expect(h.error().caught).toBe(h.error().original); expect((h.error().caught as Error).stack).toBe(h.error().stack)
      expect(h.operations).toEqual(['settings']); expect(await h.audits()).toEqual([])
    } finally { await h.close() }
  })
  for (const kind of ['check','unique'] as const) it(`独立audit真实${kind}错误保原对象500，已发送测试邮件不能回滚`, async () => {
    const h = await setup(backend)
    try {
      if (kind === 'unique') { await h.database.execute("INSERT INTO admin_audit(id,admin_user_id,action,target_type,target_id,created_at) VALUES ('old','admin','probe.run','probe','old','2026')"); await h.database.execute('CREATE UNIQUE INDEX probe_audit_unique ON admin_audit(action)') }
      else if (h.d1) { await h.database.execute('CREATE TABLE probe_audit_guard(ok INTEGER CONSTRAINT probe_audit_check CHECK(ok=1))'); await h.database.execute('CREATE TRIGGER probe_audit_reject BEFORE INSERT ON admin_audit BEGIN INSERT INTO probe_audit_guard(ok) VALUES(0); END') }
      else await h.database.execute("ALTER TABLE admin_audit ADD CONSTRAINT probe_audit_check CHECK(action<>'probe.run')")
      const before = await h.audits()
      expect((await h.request('email')).status).toBe(500); expect(h.error().caught).toBeInstanceOf(Error); expect(h.error().caught).toBe(h.error().original); expect((h.error().caught as Error).stack).toBe(h.error().stack)
      expect(h.sent).toEqual(['admin@example.com']); expect(await h.audits()).toEqual(before)
      // 独立动作无自动重试；第二次显式请求确实产生第二次外部副作用。
      expect((await h.request('email')).status).toBe(500); expect(h.sent).toEqual(['admin@example.com','admin@example.com']); expect(await h.audits()).toEqual(before)
    } finally { await h.close() }
  })
})
it('默认Workers register每请求真实D1装配，共用runner并保留旧审计形状', async () => {
  const h = await setup('d1','workers')
  try {
    for (const target of PROBE_TARGETS) expect((await h.request(target)).status).toBe(200)
    expect(h.objects.size).toBe(0); expect([...h.values.keys()].filter(key => key.startsWith('probe:'))).toEqual([]); expect(h.sent).toEqual(['admin@example.com']); expect(await h.audits()).toHaveLength(6)
    expect((await h.audits()).find(row => row.target_id === 'storage')).toMatchObject({ action: 'probe.run',detail: '{"provider":"R2","status":"ok"}' })
  } finally { await h.close() }
})
