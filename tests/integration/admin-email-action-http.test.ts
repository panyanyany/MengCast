import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAdminEmailActionRoutes, createAdminEmailQueryRoutes, createAdminEmailRoutes } from '../../src/server/admin-routes/emails'
import { adminEmailRoutes } from '../../src/server/platform/workers-admin-emails-routes'
import { createD1EmailOutboxStore, createPostgresEmailOutboxStore } from '../../src/server/platform/database/email-outbox-store'
import { createD1AdminAuditStore, createPostgresAdminAuditStore } from '../../src/server/platform/database/admin-audit-store'
import { createD1AdminEmailQueryStore, createPostgresAdminEmailQueryStore } from '../../src/server/platform/database/admin-email-query-store'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import type { EmailConfig, EmailDependencies, Mailer } from '../../src/server/email'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const origin = 'http://localhost'
afterEach(() => vi.restoreAllMocks())
/** 原生会话与真实重试/审计存储；独立origin宿主不冒称完整app的CSRF覆盖。 */
async function setup(backend: BusinessBackend, mode: 'actions' | 'combo' | 'read' | 'workers' = 'actions') {
  const h = await createBusinessHarness(backend)
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  await h.database.execute("INSERT INTO users(id,email,role,created_at) VALUES ('admin','admin@example.com','admin','2026'),('member','member@example.com','user','2026')")
  for (const userId of ['admin', 'member']) await sessions.create({ id: await sha256Hex(userId), userId, expiresAt: '2099', createdAt: '2026', userAgent: null, ip: null })
  for (const status of ['failed', 'skipped', 'pending', 'sent']) await h.database.execute(
    `INSERT INTO email_outbox(id,dedupe_key,template,to_email,params,status,next_attempt_at,created_at,attempts,last_error,delivery_claim) VALUES ('${status}','${status}','generation_failed','owner@example.com','{"generationId":"gen","credits":3}','${status}','2026','2026',4,'old-error','old-claim')`)
  let configured = true, configCalls = 0, configError: Error | undefined, caught: unknown, original: unknown, stack: string | undefined
  const operations: string[] = [], send = vi.fn(async (_message: Parameters<Mailer['send']>[0]) => ({ messageId: 'provider-new' }))
  const config: EmailConfig = { mailer: { send }, from: { email: 'from@example.com', name: 'Fixture' }, siteUrl: origin, provider: 'resend' }
  const observe = <T extends object>(target: T): T => new Proxy(target, { get(object, key) {
    const value = Reflect.get(object, key)
    return typeof value === 'function' ? async (...args: unknown[]) => {
      operations.push(String(key))
      try { return await value.apply(object, args) } catch (error) { original = error; stack = error instanceof Error ? error.stack : undefined; throw error }
    } : value
  } })
  const email: EmailDependencies = { store: observe(h.d1 ? createD1EmailOutboxStore(h.d1) : createPostgresEmailOutboxStore(h.pool!)), config() { configCalls++; if (configError) throw configError; return configured ? config : null } }
  const audit = observe(h.d1 ? createD1AdminAuditStore(h.d1) : createPostgresAdminAuditStore(h.pool!))
  const query = { store: observe(h.d1 ? createD1AdminEmailQueryStore(h.d1) : createPostgresAdminEmailQueryStore(h.pool!)), emailConfigured: () => Boolean(email.config()) }
  const actions = { email, audit }, host = new Hono<AppContext>()
  host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' }, (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  host.use('*', async (c, next) => {
    c.set('authentication', { sessions, signup, adminEmails: [], readLoginSettings: async () => ({ signupBonusCredits: 0, signupBonusValidDays: 0, referralRewardCredits: 0 }) })
    if (c.req.method === 'POST' && c.req.header('origin') !== origin) throw new ApiError(403, 'bad_origin')
    c.set('user', await loadSessionUser(c)); await next()
  })
  host.route('/admin', mode === 'workers' ? adminEmailRoutes : mode === 'combo' ? createAdminEmailRoutes<AppContext>({ query, actions }) : mode === 'read' ? createAdminEmailQueryRoutes<AppContext>(query) : createAdminEmailActionRoutes<AppContext>(actions))
  const request = (id = 'failed', user = 'admin', requestOrigin = origin, method = 'POST') => host.request(`${origin}/admin/emails${method === 'GET' ? '' : '/'+encodeURIComponent(id)+'/retry'}`, {
    method, headers: { origin: requestOrigin, cookie: user ? `sid=${user}` : '', 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}),
  }, (mode === 'workers' ? { APP_ENV: 'development', DB: h.d1, EMAIL_FROM: 'from@example.com', EMAIL: { send }, SITE_URL: origin } : {}) as unknown as Env)
  return { ...h, request, send, operations, read: () => h.database.query<Record<string, unknown>>('SELECT * FROM email_outbox ORDER BY id'), audits: () => h.database.query<Record<string, unknown>>('SELECT * FROM admin_audit ORDER BY id'),
    configure: (value: boolean) => { configured = value }, failConfig: (error: Error) => { configError = error }, configCalls: () => configCalls, error: () => ({ caught, original, stack }) }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}后台邮件重试HTTP`, () => {
  it('匿名401/普通403先于故障配置和重试能力，管理员撤权即时生效；宿主origin拒绝无写', async () => {
    const h = await setup(backend)
    try {
      const before = await h.read(); h.failConfig(new Error('config unavailable'))
      expect((await h.request('failed', '')).status).toBe(401); expect((await h.request('failed', 'member')).status).toBe(403)
      expect((await h.request('failed', 'admin', 'https://evil.example')).status).toBe(403)
      await h.database.execute("UPDATE users SET role='user' WHERE id='admin'")
      expect((await h.request()).status).toBe(403)
      expect(h.configCalls()).toBe(0); expect(h.operations).toEqual([]); expect(await h.read()).toEqual(before); expect(await h.audits()).toEqual([]); expect(h.send).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
  it('未配置先409 email_not_configured，即使missing也不reset；配置错误原对象500', async () => {
    const h = await setup(backend)
    try {
      const before = await h.read(); h.configure(false)
      expect(await (await h.request('missing')).json()).toEqual({ error: 'email_not_configured' }); expect((await h.request()).status).toBe(409)
      const error = new Error('config dependency unavailable'); h.failConfig(error)
      expect((await h.request()).status).toBe(500); expect(h.error().caught).toBe(error)
      expect(h.operations).toEqual([]); expect(await h.read()).toEqual(before); expect(await h.audits()).toEqual([]); expect(h.send).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
  it('failed/skipped真实reset投递后独立审计，完整组合GET可见状态；只读仍POST404', async () => {
    const h = await setup(backend, 'combo'), readonly = await setup(backend, 'read')
    try {
      for (const id of ['failed', 'skipped']) { const response = await h.request(id); expect(response.status).toBe(200); expect(await response.json()).toEqual({ ok: true, status: 'sent' }) }
      const rows = await h.read()
      for (const id of ['failed', 'skipped']) expect(rows.find(row => row.id === id)).toMatchObject({ status: 'sent', attempts: 1, last_error: null, delivery_claim: null, provider_message_id: 'provider-new' })
      const audits = await h.audits(); expect(audits).toHaveLength(2)
      for (const audit of audits) expect(audit).toMatchObject({ id: expect.stringMatching(/^aud_/), admin_user_id: 'admin', action: 'email.retry', target_type: 'email', target_id: expect.stringMatching(/^(failed|skipped)$/), detail: '{"status":"sent"}', created_at: expect.any(String) })
      const listing = await (await h.request('', 'admin', origin, 'GET')).json() as { configured: boolean; emails: Array<{ id: string; status: string }> }
      expect(listing.configured).toBe(true); expect(listing.emails.find(row => row.id === 'failed')?.status).toBe('sent')
      const before = await readonly.read(); expect((await readonly.request()).status).toBe(404); expect(await readonly.read()).toEqual(before); expect(await readonly.audits()).toEqual([])
    } finally { await h.close(); await readonly.close() }
  })
  it('pending/sent/missing及注入id为409非可重试，零发送零审计', async () => {
    const h = await setup(backend)
    try {
      const before = await h.read()
      for (const id of ['pending', 'sent', 'missing', "x' OR 1=1--"]) { const response = await h.request(id); expect(response.status).toBe(409); expect(await response.json()).toEqual({ error: 'email_not_retryable' }) }
      expect(await h.read()).toEqual(before); expect(await h.audits()).toEqual([]); expect(h.send).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
  it('供应商临时pending/永久failed仍200并按真实结果审计，不冒称sent', async () => {
    const h = await setup(backend); vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      h.send.mockRejectedValueOnce(new Error('temporary')).mockRejectedValueOnce(Object.assign(new Error('permanent'), { code: 'E_SUPPRESSED' }))
      expect(await (await h.request('failed')).json()).toEqual({ ok: true, status: 'pending' })
      expect(await (await h.request('skipped')).json()).toEqual({ ok: true, status: 'failed' })
      const rows = await h.read(); expect(rows.find(row => row.id === 'failed')).toMatchObject({ status: 'pending', attempts: 1, delivery_claim: null }); expect(rows.find(row => row.id === 'skipped')).toMatchObject({ status: 'failed', attempts: 1, delivery_claim: null })
      expect((await h.audits()).map(row => JSON.parse(String(row.detail)).status).sort()).toEqual(['failed', 'pending'])
    } finally { await h.close() }
  })
  it('真实reset CHECK故障原driver对象至HTTP500，状态全退无发送审计', async () => {
    const h = await setup(backend)
    try {
      const before = await h.read()
      if (h.d1) {
        await h.database.execute('CREATE TABLE http_reset_guard(ok INTEGER CONSTRAINT http_reset_check CHECK(ok=1))')
        await h.database.execute('CREATE TRIGGER http_reset_reject BEFORE UPDATE ON email_outbox BEGIN INSERT INTO http_reset_guard(ok) VALUES(0); END')
      } else await h.database.execute("ALTER TABLE email_outbox ADD CONSTRAINT http_reset_check CHECK(id<>'failed' OR status<>'pending')")
      const response = await h.request(); expect(response.status).toBe(500); expect(await response.json()).toEqual({ error: 'internal_error' })
      expect(h.error().caught).toBeInstanceOf(Error); expect(h.error().caught).toBe(h.error().original); expect((h.error().caught as Error).stack).toBe(h.error().stack)
      expect(await h.read()).toEqual(before); expect(await h.audits()).toEqual([]); expect(h.send).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
  for (const kind of ['check', 'unique'] as const) it(`独立audit真实${kind}故障500保原错，发送及sent已提交不能称回滚`, async () => {
    const h = await setup(backend)
    try {
      if (kind === 'unique') {
        await h.database.execute("INSERT INTO admin_audit(id,admin_user_id,action,target_type,target_id,created_at) VALUES ('existing','admin','email.retry','email','other','2026')")
        await h.database.execute('CREATE UNIQUE INDEX audit_action_unique ON admin_audit(action)')
      } else if (h.d1) {
        await h.database.execute('CREATE TABLE audit_guard(ok INTEGER CONSTRAINT http_audit_check CHECK(ok=1))')
        await h.database.execute('CREATE TRIGGER audit_reject BEFORE INSERT ON admin_audit BEGIN INSERT INTO audit_guard(ok) VALUES(0); END')
      } else await h.database.execute("ALTER TABLE admin_audit ADD CONSTRAINT http_audit_check CHECK(action<>'email.retry')")
      const audits = await h.audits()
      expect((await h.request()).status).toBe(500); expect(h.error().caught).toBeInstanceOf(Error); expect(h.error().caught).toBe(h.error().original); expect((h.error().caught as Error).stack).toBe(h.error().stack)
      const committed = await h.read(); expect(committed.find(row => row.id === 'failed')).toMatchObject({ status: 'sent', attempts: 1, delivery_claim: null, provider_message_id: 'provider-new' })
      expect(await h.audits()).toEqual(audits); expect(h.send).toHaveBeenCalledOnce()
      expect((await h.request()).status).toBe(409); expect(await h.read()).toEqual(committed); expect(await h.audits()).toEqual(audits); expect(h.send).toHaveBeenCalledOnce()
    } finally { await h.close() }
  })
})
it('默认Workers每请求真实D1装配，旧管理员重试及独立审计兼容', async () => {
  const h = await setup('d1', 'workers')
  try {
    const response = await h.request(); expect(response.status).toBe(200); expect(await response.json()).toEqual({ ok: true, status: 'sent' })
    expect((await h.read()).find(row => row.id === 'failed')).toMatchObject({ status: 'sent', attempts: 1, delivery_claim: null, provider_message_id: 'provider-new' })
    expect(await h.audits()).toEqual([expect.objectContaining({ admin_user_id: 'admin', action: 'email.retry', target_id: 'failed', detail: '{"status":"sent"}' })]); expect(h.send).toHaveBeenCalledOnce()
  } finally { await h.close() }
})
