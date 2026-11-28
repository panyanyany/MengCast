import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { describe, expect, it } from 'vitest'
import { createContactMessageRoutes } from '../../src/server/routes/contact'
import { contactRoutes } from '../../src/server/platform/workers-contact-routes'
import { createD1ContactMessageStore, createPostgresContactMessageStore } from '../../src/server/platform/database/contact-message-store'
import { readSessionUser } from '../../src/server/accounts/session-request'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const origin = 'http://localhost', input = { email: 'guest@example.com', message: '  This is a valid message  ', topic: 'billing', turnstileToken: 'once' }
/** 真会话和原生写存储；验证码/通知/限流为明确能力边界，不冒称外部服务联调。 */
async function setup(backend: BusinessBackend, defaults = false) {
  const h = await createBusinessHarness(backend)
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('owner','owner@example.com','2026')")
  await sessions.create({ id: await sha256Hex('owner'), userId: 'owner', expiresAt: '2099', createdAt: '2026', userAgent: null, ip: null })
  const native = h.d1 ? createD1ContactMessageStore(h.d1) : createPostgresContactMessageStore(h.pool!)
  const keys: string[] = [], events: string[] = [], tokens = new Set<string>(), notifications: unknown[] = []
  let caught: unknown, original: unknown, stack: string | undefined, limitError: Error | undefined, captchaError: Error | undefined, notifyError: Error | undefined
  const marker = h.d1 ? '?' : '$1'
  const metadata = new WeakMap<Request, { clientIp: string | null }>()
  let metadataReads = 0
  const trustedMetadata = (request: Request) => { metadataReads++; return metadata.get(request) ?? { clientIp: null } }
  const host = new Hono<AppContext>()
  host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' }, (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  // 独立宿主只验证origin边界，完整app公共CSRF由旧contact-routes单测和父E2E验证。
  host.use('*', async (c, next) => {
    c.set('authentication', { sessions, signup, adminEmails: [], readLoginSettings: async () => ({ signupBonusCredits: 0, signupBonusValidDays: 0, referralRewardCredits: 0 }) })
    if (c.req.header('origin') !== origin) throw new ApiError(403, 'bad_origin')
    c.set('user', defaults ? await loadSessionUser(c) : await readSessionUser(c.req.raw, { sessions, cookieName: 'sid' }))
    // 注入会话已解析，原生业务后续不得依赖Cloudflare环境。
    if (!defaults) Object.defineProperty(c, 'env', { get() { throw new Error('native contact must not read Env') } })
    await next()
  })
  host.route('/', defaults ? contactRoutes : createContactMessageRoutes<AppContext>({
    trustedMetadata,
    store: { async insert(command) { events.push('insert'); try { await native.insert(command) } catch (error) { original = error; stack = error instanceof Error ? error.stack : undefined; throw error } } },
    async limit(key) { keys.push(key); events.push('limit'); if (limitError) throw limitError },
    async verifyTurnstile(token, ip) {
      events.push(`verify:${token}:${ip}`)
      if (captchaError) throw captchaError
      if (!token || tokens.has(token)) throw new ApiError(400, 'captcha_failed')
      tokens.add(token)
    },
    async notify(message) {
      events.push('notify'); notifications.push(message)
      expect(await h.database.first(`SELECT email,topic,message FROM contact_messages WHERE id=${marker}`, [message.id])).toEqual({ email: message.email, topic: message.topic, message: message.message })
      if (notifyError) throw notifyError
    },
  }))
  const env = defaults ? { APP_ENV: 'development', DB: h.d1, KV: h.kv, ADMIN_EMAILS: 'admin@example.com', SITE_URL: origin,
    AUTH_LIMITER: { async limit({ key }: { key: string }) { keys.push(key); return { success: !limitError } } } } : undefined
  const request = (body: unknown = input, user = '', path = '/api/contact', requestOrigin = origin, ip?: string, trustedIp: string | null = ip ?? null) => {
    const request = new Request(origin + path, { method: 'POST', headers: { origin: requestOrigin, cookie: user ? `sid=${user}` : '', 'content-type': 'application/json', ...(ip ? { 'cf-connecting-ip': ip } : {}) }, body: JSON.stringify(body) })
    metadata.set(request, { clientIp: trustedIp })
    return defaults ? host.request(request, undefined, env as unknown as Env) : host.request(request)
  }
  return { ...h, metadataReads: () => metadataReads, request, keys, events, notifications, tokens, error: () => ({ caught, original, stack }),
    failLimit: (error?: Error) => { limitError = error }, failCaptcha: (error: Error) => { captchaError = error }, failNotify: (error: Error) => { notifyError = error } }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}联系表单HTTP`, () => {
  it('同一router逐请求使用可信连接IP，伪CF头及明确缺失不能覆盖限流和验证码来源', async () => {
    const h = await setup(backend)
    try {
      for (const [i, ip] of ['198.51.100.10', '198.51.100.11', null].entries()) {
        expect((await h.request({ ...input, turnstileToken: `metadata-${i}` }, '', undefined, origin, '203.0.113.99', ip)).status).toBe(201)
      }
      expect(h.keys).toEqual(['contact:198.51.100.10', 'contact:198.51.100.11', 'contact:local'])
      expect(h.events.filter(event => event.startsWith('verify:'))).toEqual(['verify:metadata-0:198.51.100.10', 'verify:metadata-1:198.51.100.11', 'verify:metadata-2:undefined'])
      expect(h.metadataReads()).toBe(3); expect(await h.database.query('SELECT id FROM contact_messages')).toHaveLength(3); expect(h.notifications).toHaveLength(3)
    } finally { await h.close() }
  })
  it('游客201真实保存trim字段、NULL用户，先限流验证码/写入后再通知', async () => {
    const h = await setup(backend)
    try {
      const response = await h.request(input, '', undefined, origin, '203.0.113.1')
      expect(response.status).toBe(201); expect(await response.json()).toEqual({ ok: true })
      const rows = await h.database.query<Record<string, unknown>>('SELECT * FROM contact_messages')
      expect(rows).toHaveLength(1); expect(rows[0]).toEqual({ id: expect.stringMatching(/^msg_/), user_id: null, email: input.email, topic: 'billing', message: input.message.trim(), status: 'open', created_at: expect.any(String) })
      expect(Number.isNaN(Date.parse(String(rows[0]!.created_at)))).toBe(false)
      expect(h.keys).toEqual(['contact:203.0.113.1']); expect(h.events).toEqual(['limit', 'verify:once:203.0.113.1', 'insert', 'notify'])
      expect(h.notifications).toEqual([{ id: rows[0]!.id, email: input.email, topic: 'billing', message: input.message.trim() }])
    } finally { await h.close() }
  })
  it('真会话email回退与可信userId，显式空邮箱仍非法，不采信浏览器userId', async () => {
    const h = await setup(backend)
    try {
      expect((await h.request({ message: input.message, userId: 'other', turnstileToken: 'first' }, 'owner')).status).toBe(201)
      expect(await h.database.query('SELECT user_id,email,topic FROM contact_messages')).toEqual([{ user_id: 'owner', email: 'owner@example.com', topic: 'general' }])
      expect((await h.request({ ...input, email: '', turnstileToken: 'unused' }, 'owner')).status).toBe(400)
      expect(h.tokens.has('unused')).toBe(false); expect(h.notifications).toHaveLength(1)
    } finally { await h.close() }
  })
  it('校验先于单次验证码消费，非法邮箱/9或5001字符零写，同token修正可用但重放拒绝', async () => {
    const h = await setup(backend)
    try {
      for (const body of [{ ...input, email: 'bad' }, { ...input, message: 'x'.repeat(9) }, { ...input, message: 'x'.repeat(5001) }]) expect((await h.request(body)).status).toBe(400)
      expect(h.events).toEqual(['limit', 'limit', 'limit']); expect(h.tokens.size).toBe(0)
      expect(await h.database.query('SELECT * FROM contact_messages')).toEqual([])
      expect((await h.request()).status).toBe(201); expect((await h.request()).status).toBe(400)
      expect(await h.database.query('SELECT id FROM contact_messages')).toHaveLength(1); expect(h.notifications).toHaveLength(1)
    } finally { await h.close() }
  })
  it('四种topic保原白名单，未知回general，消息10和5000字符边界可提交', async () => {
    const h = await setup(backend)
    try {
      for (const [i, topic] of ['general', 'billing', 'bug', 'partnership', 'unknown'].entries()) {
        expect((await h.request({ ...input, topic, message: 'x'.repeat(i === 0 ? 5000 : 10), turnstileToken: `t${i}` })).status).toBe(201)
      }
      const rows = await h.database.query<{ topic: string; message: string }>('SELECT topic,message FROM contact_messages')
      expect(rows.map(row => row.topic).sort()).toEqual(['billing', 'bug', 'general', 'general', 'partnership'])
      expect(rows.map(row => row.message.length).sort((a, b) => a-b)).toEqual([10, 10, 10, 10, 5000]); expect(h.keys).toEqual(Array(5).fill('contact:local'))
    } finally { await h.close() }
  })
  it('限流拒绝与未知故障先于验证码；验证码原错误500均零写零通知', async () => {
    const h = await setup(backend)
    try {
      h.failLimit(new ApiError(429, 'rate_limited')); expect((await h.request()).status).toBe(429)
      const limit = new Error('limiter unavailable'); h.failLimit(limit)
      expect((await h.request()).status).toBe(500); expect(h.error().caught).toBe(limit); expect(h.events).toEqual(['limit', 'limit'])
      h.failLimit(); const captcha = new Error('captcha unavailable'); h.failCaptcha(captcha)
      expect((await h.request()).status).toBe(500); expect(h.error().caught).toBe(captcha)
      expect(await h.database.query('SELECT * FROM contact_messages')).toEqual([]); expect(h.notifications).toEqual([])
    } finally { await h.close() }
  })
  it('真实数据库约束失败500保原对象stack，token已消费但无写入或通知', async () => {
    const h = await setup(backend)
    try {
      if (h.d1) {
        await h.database.execute('CREATE TABLE message_guard(ok INTEGER CONSTRAINT message_tail CHECK(ok=1))')
        await h.database.execute('CREATE TRIGGER reject_message BEFORE INSERT ON contact_messages BEGIN INSERT INTO message_guard(ok) VALUES(0); END')
      } else await h.database.execute("ALTER TABLE contact_messages ADD CONSTRAINT message_tail CHECK(message!='This is a valid message')")
      expect((await h.request()).status).toBe(500)
      expect(h.error().caught).toBeInstanceOf(Error); expect(h.error().caught).toBe(h.error().original); expect((h.error().caught as Error).stack).toBe(h.error().stack)
      expect(h.tokens.has('once')).toBe(true); expect(await h.database.query('SELECT * FROM contact_messages')).toEqual([]); expect(h.notifications).toEqual([])
    } finally { await h.close() }
  })
  it('注入通知抛错保原对象500，但保存已提交不冒称回滚；默认通知自有安全策略', async () => {
    const h = await setup(backend)
    try {
      const error = new Error('notification unavailable'); h.failNotify(error)
      expect((await h.request()).status).toBe(500); expect(h.error().caught).toBe(error); expect((h.error().caught as Error).stack).toBe(error.stack)
      expect(await h.database.query('SELECT message FROM contact_messages')).toEqual([{ message: input.message.trim() }])
      expect(h.events).toEqual(['limit', 'verify:once:undefined', 'insert', 'notify'])
    } finally { await h.close() }
  })
  it('独立宿主origin拒绝和native举报404先于任何能力，不伪实现S36', async () => {
    const h = await setup(backend)
    try {
      expect((await h.request(input, '', undefined, 'https://other.example')).status).toBe(403)
      expect((await h.request(input, '', '/api/takedowns')).status).toBe(404)
      expect(h.events).toEqual([]); expect(await h.database.query('SELECT * FROM contact_messages')).toEqual([])
    } finally { await h.close() }
  })
})
it('默认Workers原生contact及独立旧举报adapter，管理员通知仍走真实发件箱', async () => {
  const h = await setup('d1', true)
  try {
    expect((await h.request()).status).toBe(201)
    expect(await h.database.query('SELECT template,to_email FROM email_outbox')).toEqual([{ template: 'admin_contact', to_email: 'admin@example.com' }])
    expect((await h.request({}, '', '/api/takedowns')).status).toBe(400)
    h.failLimit(new Error('deny')); expect((await h.request()).status).toBe(429)
    expect(await h.database.query('SELECT id FROM contact_messages')).toHaveLength(1)
  } finally { await h.close() }
})
