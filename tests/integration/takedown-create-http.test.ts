import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { describe, expect, it } from 'vitest'
import { createContactMessageRoutes, createTakedownRoutes } from '../../src/server/routes/contact'
import { contactRoutes } from '../../src/server/platform/workers-contact-routes'
import { createD1TakedownCreateStore, createPostgresTakedownCreateStore } from '../../src/server/platform/database/takedown-create-store'
import { createD1ContactMessageStore, createPostgresContactMessageStore } from '../../src/server/platform/database/contact-message-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import { readSessionUser } from '../../src/server/accounts/session-request'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import type { TakedownCreateDependencies } from '../../src/server/takedown'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { site } from '../../src/config/site'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const origin = 'http://localhost', input = { name: ' Reporter ',email: 'guest@example.com',contentRef: 'unresolved content',details: '',reason: 'copyright',attest: true,turnstileToken: 'once',locale: 'zh' }
/** 原生双库会话和存储；通知/验证码/限流为受控边界，不替代外部联调。 */
async function setup(backend: BusinessBackend, mode: 'report' | 'contact' | 'workers' = 'report') {
  const h = await createBusinessHarness(backend)
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('owner','owner@example.com','2026')")
  await sessions.create({ id: await sha256Hex('owner'),userId: 'owner',expiresAt: '2099',createdAt: '2026',userAgent: null,ip: null })
  const native = h.d1 ? createD1TakedownCreateStore(h.d1) : createPostgresTakedownCreateStore(h.pool!)
  const events: string[] = [], keys: string[] = [], tokens = new Set<string>(), notifications: Array<Parameters<TakedownCreateDependencies['notify']>[0]> = []
  let caught: unknown, original: unknown, stack: string | undefined, limitError: Error | undefined, captchaError: Error | undefined, notifyError: Error | undefined
  const create: TakedownCreateDependencies = {
    store: { async insert(command) { events.push('insert'); try { await native.insert(command) } catch (error) { original = error; stack = error instanceof Error ? error.stack : undefined; throw error } },generationIdByShareId: shareId => native.generationIdByShareId(shareId) },
    async notify(report) { events.push('notify'); notifications.push(report)
      expect(await h.database.first(`SELECT id FROM takedown_requests WHERE id=${h.d1 ? '?' : '$1'}`,[report.id])).toEqual({ id: report.id })
      if (notifyError) throw notifyError
    },
  }
  const limit = async (key: string) => { keys.push(key); events.push('limit'); if (limitError) throw limitError }
  const verifyTurnstile = async (token: string | undefined, ip: string | undefined) => { events.push(`verify:${token}:${ip}`)
    if (captchaError) throw captchaError
    if (!token || tokens.has(token)) throw new ApiError(400,'captcha_failed'); tokens.add(token)
  }
  const metadata = new WeakMap<Request, { clientIp: string | null }>()
  let metadataReads = 0
  const trustedMetadata = (request: Request) => { metadataReads++; return metadata.get(request) ?? { clientIp: null } }
  const host = new Hono<AppContext>()
  host.onError((error,c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },(error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  // 仅证明独立宿主拒绝origin，全app内联CSRF/CORS与完整VPS另行验收。
  host.use('*',async (c,next) => {
    c.set('authentication',{ sessions,signup,adminEmails: [],readLoginSettings: async () => ({ signupBonusCredits: 0,signupBonusValidDays: 0,referralRewardCredits: 0 }) })
    if (c.req.header('origin') !== origin) throw new ApiError(403,'bad_origin')
    c.set('user',mode === 'workers' ? await loadSessionUser(c) : await readSessionUser(c.req.raw, { sessions, cookieName: 'sid' }))
    // 注入会话已解析，原生业务后续不得依赖Cloudflare环境。
    if (mode !== 'workers') Object.defineProperty(c, 'env', { get() { throw new Error('native report must not read Env') } })
    await next()
  })
  host.route('/',mode === 'workers' ? contactRoutes : mode === 'report' ? createTakedownRoutes<AppContext>({ create,limit,verifyTurnstile,trustedMetadata }) : createContactMessageRoutes<AppContext>({ trustedMetadata,store: h.d1 ? createD1ContactMessageStore(h.d1) : createPostgresContactMessageStore(h.pool!),limit,verifyTurnstile,notify: async message => { events.push(`contact:${message.id}`) } }))
  const env = mode === 'workers' ? { APP_ENV: 'development',DB: h.d1,KV: h.kv,ADMIN_EMAILS: 'admin@example.com',SITE_URL: origin,AUTH_LIMITER: { async limit({ key }: { key: string }) { keys.push(key); return { success: !limitError } } } } : undefined
  const request = (body: unknown = input,user = '',path = '/api/takedowns',requestOrigin = origin,ip?: string,raw = false,trustedIp: string | null = ip ?? null) => {
    const request = new Request(origin + path, { method: 'POST', headers: { origin: requestOrigin, cookie: user ? `sid=${user}` : '', 'content-type': 'application/json', ...(ip ? { 'cf-connecting-ip': ip } : {}) }, body: raw ? String(body) : JSON.stringify(body) })
    metadata.set(request, { clientIp: trustedIp })
    return mode === 'workers' ? host.request(request, undefined, env as unknown as Env) : host.request(request)
  }
  return { ...h, metadataReads: () => metadataReads,request,events,keys,tokens,notifications,error: () => ({ caught,original,stack }),rows: () => h.database.query<Record<string,unknown>>('SELECT * FROM takedown_requests'),failLimit: (error?: Error) => { limitError = error },failCaptcha: (error?: Error) => { captchaError = error },failNotify: (error: Error) => { notifyError = error } }
}
for (const backend of ['d1','postgres'] as const) describe(`${backend}举报表单HTTP`, () => {
  it('同一router逐请求使用可信连接IP，伪CF头及明确缺失不能覆盖限流和验证码来源', async () => {
    const h = await setup(backend)
    try {
      for (const [i, ip] of ['198.51.100.10', '198.51.100.11', null].entries()) {
        expect((await h.request({ ...input, turnstileToken: `metadata-${i}` }, '', undefined, origin, '203.0.113.99', false, ip)).status).toBe(201)
      }
      expect(h.keys).toEqual(['takedown:198.51.100.10', 'takedown:198.51.100.11', 'takedown:local'])
      expect(h.events.filter(event => event.startsWith('verify:'))).toEqual(['verify:metadata-0:198.51.100.10', 'verify:metadata-1:198.51.100.11', 'verify:metadata-2:undefined'])
      expect(h.metadataReads()).toBe(3); expect(await h.rows()).toHaveLength(3); expect(h.notifications).toHaveLength(3)
    } finally { await h.close() }
  })
  it('匿名201与服务ID/SLA、NULL身份、规范字段；limit→验证码一次→持久化→通知', async () => {
    const h = await setup(backend)
    try {
      const response = await h.request(input,'',undefined,origin,'203.0.113.1'); expect(response.status).toBe(201)
      const body = await response.json() as { report: { id: string;dueAt: string } }; expect(body).toEqual({ report: { id: expect.stringMatching(/^tdr_/),dueAt: expect.any(String) } })
      const row = (await h.rows())[0]!; expect(row).toMatchObject({ id: body.report.id,reporter_name: 'Reporter',reporter_email: input.email,reporter_user_id: null,generation_id: null,locale: 'zh',status: 'open',details: null,is_depicted: 0 })
      expect(Date.parse(body.report.dueAt)-Date.parse(String(row.created_at))).toBe(site.takedownSlaHours*3600_000)
      expect(h.events).toEqual(['limit','verify:once:203.0.113.1','insert','notify']); expect(h.keys).toEqual(['takedown:203.0.113.1']); expect(h.notifications[0]?.receipt).toBe(false)
    } finally { await h.close() }
  })
  it('真实登录会话身份不采信浏览器，只有本人邮箱忽略大小写得回执；locale白名单', async () => {
    const h = await setup(backend)
    try {
      for (const [i,locale] of ['en','zh','fr',null].entries()) expect((await h.request({ ...input,email: i === 0 ? 'OWNER@example.com' : input.email,reporter_user_id: 'forged',locale,turnstileToken: `t${i}` },'owner')).status).toBe(201)
      expect(h.notifications.map(row => ({ receipt: row.receipt,user: row.reporter_user_id,locale: row.locale }))).toEqual([{ receipt: true,user: 'owner',locale: 'en' },{ receipt: false,user: 'owner',locale: 'zh' },{ receipt: false,user: 'owner',locale: null },{ receipt: false,user: 'owner',locale: null }])
      expect((await h.rows()).every(row => row.reporter_user_id === 'owner')).toBe(true)
    } finally { await h.close() }
  })
  it('字段先校验，错误不消耗同token；修正可201，重放400零重复写', async () => {
    const h = await setup(backend)
    try {
      for (const patch of [{ name: '' },{ email: 'bad' },{ contentRef: 'xx' },{ reason: 'unknown' },{ attest: false }]) expect((await h.request({ ...input,...patch })).status).toBe(400)
      expect(h.events).toEqual(Array(5).fill('limit')); expect(h.tokens.size).toBe(0); expect(await h.rows()).toEqual([])
      expect((await h.request()).status).toBe(201); expect((await h.request()).status).toBe(400)
      expect(await h.rows()).toHaveLength(1); expect(h.notifications).toHaveLength(1); expect(h.tokens.size).toBe(1)
    } finally { await h.close() }
  })
  it('非法JSON在限流后拒绝，验证码不消费；限流429/未知错误先于解析', async () => {
    const h = await setup(backend)
    try {
      expect((await h.request('{','',undefined,origin,undefined,true)).status).toBe(400); expect(h.events).toEqual(['limit'])
      h.failLimit(new ApiError(429,'rate_limited')); expect((await h.request()).status).toBe(429)
      const error = new Error('limiter unavailable'); h.failLimit(error)
      expect((await h.request('{','',undefined,origin,undefined,true)).status).toBe(500); expect(h.error().caught).toBe(error)
      expect(h.events).toEqual(['limit','limit','limit']); expect(h.tokens.size).toBe(0); expect(await h.rows()).toEqual([])
    } finally { await h.close() }
  })
  it('验证码原错误与未知错误不吞，零举报零通知', async () => {
    const h = await setup(backend)
    try {
      for (const error of [new ApiError(503,'captcha_unavailable'),new Error('captcha dependency')]) { h.failCaptcha(error); expect((await h.request()).status).toBe(error instanceof ApiError ? 503 : 500); expect(h.error().caught).toBe(error) }
      expect(h.keys).toEqual(['takedown:local','takedown:local']); expect(await h.rows()).toEqual([]); expect(h.notifications).toEqual([])
    } finally { await h.close() }
  })
  it('真实数据库尾CHECK失败原对象500，token消费但零写零通知', async () => {
    const h = await setup(backend)
    try {
      if (h.d1) { await h.database.execute('CREATE TABLE report_guard(ok INTEGER CONSTRAINT report_tail CHECK(ok=1))'); await h.database.execute('CREATE TRIGGER report_reject AFTER INSERT ON takedown_requests BEGIN INSERT INTO report_guard(ok) VALUES(0); END') }
      else await h.database.execute("ALTER TABLE takedown_requests ADD CONSTRAINT report_tail CHECK(reporter_name<>'Reporter')")
      expect((await h.request()).status).toBe(500); expect(h.error().caught).toBeInstanceOf(Error); expect(h.error().caught).toBe(h.error().original); expect((h.error().caught as Error).stack).toBe(h.error().stack)
      expect(h.tokens.has('once')).toBe(true); expect(await h.rows()).toEqual([]); expect(h.notifications).toEqual([])
    } finally { await h.close() }
  })
  it('注入通知原错500但举报提交保留，不自动重试；独立联系factory仍举报404', async () => {
    const h = await setup(backend), contact = await setup(backend,'contact')
    try {
      const error = new Error('notify failed'); h.failNotify(error)
      expect((await h.request()).status).toBe(500); expect(h.error().caught).toBe(error); expect(await h.rows()).toHaveLength(1); expect(h.notifications).toHaveLength(1)
      expect((await contact.request()).status).toBe(404); expect(contact.events).toEqual([]); expect(await contact.rows()).toEqual([])
      expect((await h.request(input,'',undefined,'https://evil.example')).status).toBe(403); expect(await h.rows()).toHaveLength(1)
    } finally { await h.close(); await contact.close() }
  })
})
it('默认Workers同时保留联系与举报，真实D1/通知入箱；原AUTH_LIMITER拒绝无新写', async () => {
  const h = await setup('d1','workers')
  try {
    expect((await h.request()).status).toBe(201); expect(await h.rows()).toHaveLength(1)
    expect((await h.request({ email: input.email,message: 'valid contact message' },'','/api/contact')).status).toBe(201)
    expect(await h.database.query('SELECT template,status FROM email_outbox ORDER BY template')).toEqual([{ template: 'admin_contact',status: 'skipped' },{ template: 'admin_takedown',status: 'skipped' }])
    expect(await h.database.query('SELECT id FROM contact_messages')).toHaveLength(1)
    h.failLimit(new Error('denied')); expect((await h.request()).status).toBe(429); expect(await h.rows()).toHaveLength(1)
  } finally { await h.close() }
})
