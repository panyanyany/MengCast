import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { createAdminEmailQueryRoutes } from '../../src/server/admin-routes/emails'

import { describe, expect, it } from 'vitest'
import { createD1AdminEmailQueryStore, createPostgresAdminEmailQueryStore } from '../../src/server/platform/database/admin-email-query-store'
import { adminRoutes } from '../../src/server/platform/workers-admin-routes'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const origin = 'http://localhost'
/** 使用真实会话与原生查询；PG宿主无DB或媒体绑定，默认Workers单独验证。 */
async function setup(backend: BusinessBackend, defaults = false) {
  const h = await createBusinessHarness(backend)
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  await h.database.execute("INSERT INTO users(id,email,role,created_at) VALUES ('admin','admin@example.com','admin','2020'),('member','member@example.com','user','2020')")
  for (const userId of ['admin', 'member']) await sessions.create({ id: await sha256Hex(userId), userId, expiresAt: '2099', createdAt: '2026', userAgent: null, ip: null })
  for (const [id, key, email, status, created] of [['e1', 'Generation_Succeeded:ABC', 'Alice@Example.com', 'sent', '2020'], ['e2', 'failed:job', 'bob@example.com', 'failed', '2022']]) {
    const p = (i: number) => h.d1 ? '?' : `$${i}`
    await h.database.execute(`INSERT INTO email_outbox(id,dedupe_key,template,to_email,status,next_attempt_at,created_at,params) VALUES (${Array.from({ length: 8 }, (_, i) => p(i + 1)).join(',')})`, [id, key, 'generation_succeeded', email, status, '2099', created, '{"secret":"private-body"}'])
  }
  const store = h.d1 ? createD1AdminEmailQueryStore(h.d1) : createPostgresAdminEmailQueryStore(h.pool!)
  let original: unknown, caught: unknown, stack: string | undefined, calls = 0, configCalls = 0, configured = false, configError: Error | undefined
  // 只观测原生能力抛出的同一个错误对象，宿主不得替换未知错误。
  const observe = <T extends object>(store: T): T => new Proxy(store, { get(target, key) {
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? async (...args: unknown[]) => {
      calls++
      try { return await value.apply(target, args) } catch (error) { original = error; stack = error instanceof Error ? error.stack : undefined; throw error }
    } : value
  } })
  let workerConfig: Record<string, unknown> = {}
  const host = new Hono<AppContext>()
  host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' }, (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  host.use('*', async (c, next) => {
    c.set('authentication', { sessions, signup, adminEmails: [], readLoginSettings: async () => ({ signupBonusCredits: 0, signupBonusValidDays: 0, referralRewardCredits: 0 }) })
    if (c.req.method === 'POST' && c.req.header('origin') !== origin) throw new ApiError(403, 'bad_origin')
    c.set('user', await loadSessionUser(c)); await next()
  })
  host.route('/admin', defaults ? adminRoutes : createAdminEmailQueryRoutes<AppContext>({ store: observe(store), emailConfigured() { configCalls++; if (configError) throw configError; return configured } }))
  const request = (path = '/emails', method = 'GET', body: unknown = {}, user = 'admin', requestOrigin = origin) => host.request(`${origin}/admin${path}`, {
    method, headers: { cookie: user ? `sid=${user}` : '', origin: requestOrigin, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
  }, (defaults ? { APP_ENV: 'development', DB: h.d1, ...workerConfig } : {}) as unknown as Env)
  return { ...h, request, configureWorkers: (value: Record<string, unknown>) => { workerConfig = value }, error: () => ({ original, caught, stack }), calls: () => calls, configCalls: () => configCalls, configure: (value: boolean) => { configured = value }, failConfig: (error: Error) => { configError = error } }
}

for (const backend of ['d1', 'postgres'] as const) describe(`${backend}邮件只读HTTP`, () => {
  it('故障表和配置下匿名401/普通403先于两种能力', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE email_outbox RENAME TO unavailable_table')
      h.failConfig(new Error('config unavailable'))
      expect((await h.request(undefined, undefined, undefined, '')).status).toBe(401)
      expect((await h.request(undefined, undefined, undefined, 'member')).status).toBe(403)
      expect(h.calls()).toBe(0); expect(h.configCalls()).toBe(0)
    } finally { await h.close() }
  })
  it('管理员摘要按created排序，configured仅布尔值且每请求读取', async () => {
    const h = await setup(backend)
    try {
      const response = await h.request(); expect(response.status).toBe(200)
      const data = await response.json() as { emails: Array<Record<string, unknown>>; configured: boolean }
      expect(data.emails.map(row => row.id)).toEqual(['e2', 'e1']); expect(data.configured).toBe(false)
      expect(data.emails[1]).toEqual({ id: 'e1', dedupe_key: 'Generation_Succeeded:ABC', template: 'generation_succeeded', to_email: 'Alice@Example.com', locale: 'en', subject: null, status: 'sent', attempts: 0, next_attempt_at: '2099', provider_message_id: null, last_error: null, created_at: '2020', sent_at: null })
      expect(JSON.stringify(data)).not.toContain('private-body')
      h.configure(true)
      expect(await (await h.request()).json()).toMatchObject({ configured: true })
      expect(h.configCalls()).toBe(2)
    } finally { await h.close() }
  })
  it('status/q/page沿原接口，大小写邮箱及key匹配、通配和注入边界保持', async () => {
    const h = await setup(backend)
    try {
      const data = async (path: string) => { const response = await h.request(path); expect(response.status).toBe(200); return await response.json() as { emails: Array<{ id: string }> } }
      for (const q of ['  ALICE@EXAMPLE.COM ', ' generation_SUCCEEDED:abc ', 'alice%']) expect((await data('/emails?q='+encodeURIComponent(q))).emails.map(row => row.id)).toEqual(['e1'])
      expect((await data('/emails?status=failed')).emails.map(row => row.id)).toEqual(['e2'])
      expect((await data('/emails?status=failed&q=alice')).emails).toEqual([])
      expect((await data('/emails?page=2')).emails).toEqual([])
      expect((await data('/emails?status='+encodeURIComponent("sent' OR 1=1 --"))).emails).toEqual([])
      expect((await data('/emails?q='+encodeURIComponent("' OR 1=1 --"))).emails).toEqual([])
    } finally { await h.close() }
  })
  it('合法origin POST retry404不挂D1写fallback且零写入', async () => {
    const h = await setup(backend)
    try {
      const before = await h.database.query('SELECT * FROM email_outbox ORDER BY id')
      expect((await h.request('/emails/e2/retry', 'POST')).status).toBe(404)
      expect(h.calls()).toBe(0); expect(h.configCalls()).toBe(0)
      expect(await h.database.query('SELECT * FROM email_outbox ORDER BY id')).toEqual(before)
      expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
    } finally { await h.close() }
  })
  it('真实查询故障500保原对象stack，不返回空列表', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE email_outbox RENAME TO unavailable_table')
      expect((await h.request()).status).toBe(500)
      expect(h.error().caught).toBeInstanceOf(Error); expect(h.error().caught).toBe(h.error().original)
      expect((h.error().caught as Error).stack).toBe(h.error().stack); expect(h.error().stack).toBeTruthy()
    } finally { await h.close() }
  })
  it('配置摘要故障500保原错误，不降为configured false', async () => {
    const h = await setup(backend)
    try {
      const error = new Error('configuration unavailable'), stack = error.stack
      h.failConfig(error)
      expect((await h.request()).status).toBe(500)
      expect(h.error().caught).toBe(error); expect((h.error().caught as Error).stack).toBe(stack)
    } finally { await h.close() }
  })
})
it('默认Workers逐请求D1列表及缺配置retry409保持', async () => {
  const h = await setup('d1', true)
  try {
    expect(await (await h.request()).json()).toMatchObject({ emails: [{ id: 'e2' }, { id: 'e1' }], configured: false })
    const response = await h.request('/emails/e2/retry', 'POST')
    expect(response.status).toBe(409); expect(await response.json()).toEqual({ error: 'email_not_configured' })
    // 只检查配置摘要与不可重试状态，不发起任何外部邮件请求。
    h.configureWorkers({ EMAIL_FROM: 'sender@example.com', RESEND_API_KEY: 'fixture-key-no-send' })
    expect(await (await h.request()).json()).toMatchObject({ configured: true })
    const sent = await h.request('/emails/e1/retry', 'POST')
    expect(sent.status).toBe(409); expect(await sent.json()).toEqual({ error: 'email_not_retryable' })
    expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
  } finally { await h.close() }
})
