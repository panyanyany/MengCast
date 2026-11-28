import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { app } from '#/server/app'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

const ORIGIN = 'http://localhost'
const report = { name: '举报人', email: 'reporter@example.com', contentRef: 'some-content', reason: 'other', attest: true, signature: '举报人', locale: 'zh' }

describe('联系与举报 HTTP 入口', () => {
  let sqlite: DatabaseSync
  let env: Env
  let cookie: string
  // 只替换外部边界；通知、发件箱和会话仍运行真实实现。
  const post = (path: string, body: unknown, origin = ORIGIN) => app.request(`${ORIGIN}${path}`, {
    method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
  }, env)
  const count = (table: 'takedown_requests' | 'contact_messages' | 'email_outbox') => sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()
  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:')
    migrate(sqlite)
    cookie = ''
    // 显式提供允许的限流边界；配置缺失仍由真实运行时拒绝。
    env = { DB: d1Shim(sqlite), KV: kvShim(), APP_ENV: 'development', SITE_URL: ORIGIN,
      AUTH_LIMITER: { limit: async () => ({ success: true }) },
      ADMIN_EMAILS: 'admin@example.com', SESSION_SECRET: 'test-session-secret-0123456789abcdef' } as unknown as Env
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('unexpected external HTTP') }))
  })
  afterEach(() => { sqlite.close(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

  it('非法举报先校验字段，不消耗验证码或落库', async () => {
    env.TURNSTILE_SITE_KEY = 'site'
    env.TURNSTILE_SECRET_KEY = 'secret'
    const response = await post('/api/takedowns', { ...report, attest: false, turnstileToken: 'token' })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'invalid_report' })
    expect(count('takedown_requests')).toEqual({ n: 0 })
    expect(count('email_outbox')).toEqual({ n: 0 })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('匿名或已登录填写他人邮箱均不生成举报回执', async () => {
    expect((await post('/api/takedowns', report)).status).toBe(201)
    const login = await post('/api/auth/dev-login', { email: 'account@example.com' })
    cookie = login.headers.get('set-cookie')!.split(';')[0]!
    expect((await post('/api/takedowns', report)).status).toBe(201)
    expect(count('takedown_requests')).toEqual({ n: 2 })
    expect(sqlite.prepare('SELECT template, to_email, status FROM email_outbox').all()).toEqual([
      { template: 'admin_takedown', to_email: 'admin@example.com', status: 'skipped' },
      { template: 'admin_takedown', to_email: 'admin@example.com', status: 'skipped' },
    ])
    expect(fetch).not.toHaveBeenCalled()
  })

  it('真实登录本人邮箱可生成中文回执，邮件仅经隔离 binding', async () => {
    const login = await post('/api/auth/dev-login', { email: report.email })
    cookie = login.headers.get('set-cookie')!.split(';')[0]!
    env.EMAIL_FROM = 'no-reply@example.com'
    env.EMAIL = { send: async () => ({ messageId: 'isolated-test-message' }) } as unknown as Env['EMAIL']
    const response = await post('/api/takedowns', report)
    expect(response.status).toBe(201)
    const body = await response.json() as { report: { id: string; dueAt: string } }
    expect(body.report.id).toMatch(/^tdr_/)
    expect(Date.parse(body.report.dueAt)).toBeGreaterThan(Date.now())
    expect(sqlite.prepare("SELECT to_email, locale, status, provider_message_id FROM email_outbox WHERE template = 'takedown_received'").get())
      .toEqual({ to_email: report.email, locale: 'zh', status: 'sent', provider_message_id: 'isolated-test-message' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('联系字段失败不落库；有效留言只通知管理员', async () => {
    expect((await post('/api/contact', { email: 'bad', message: '有效内容至少十个字符以上' })).status).toBe(400)
    expect((await post('/api/contact', { email: report.email, message: 'short' })).status).toBe(400)
    expect(count('contact_messages')).toEqual({ n: 0 })
    expect((await post('/api/contact', { email: report.email, topic: 'unknown', message: '  有效内容至少十个字符以上  ' })).status).toBe(201)
    expect(sqlite.prepare('SELECT email, topic, message, user_id, status FROM contact_messages').get())
      .toEqual({ email: report.email, topic: 'general', message: '有效内容至少十个字符以上', user_id: null, status: 'open' })
    expect(sqlite.prepare('SELECT template, to_email FROM email_outbox').all())
      .toEqual([{ template: 'admin_contact', to_email: 'admin@example.com' }])
  })

  it.each(['/api/contact', '/api/takedowns'])('%s 保留公共 CSRF、限流和验证码拒绝', async (path) => {
    const body = { ...report, message: '有效内容至少十个字符以上', turnstileToken: 'token' }
    expect((await post(path, body, 'https://untrusted.example')).status).toBe(403)
    env.AUTH_LIMITER = { limit: async () => ({ success: false }) } as Env['AUTH_LIMITER']
    expect((await post(path, body)).status).toBe(429)
    env.AUTH_LIMITER = { limit: async () => ({ success: true }) } as Env['AUTH_LIMITER']
    env.TURNSTILE_SITE_KEY = 'site'
    env.TURNSTILE_SECRET_KEY = 'secret'
    vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ success: false })))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect((await post(path, body)).status).toBe(400)
    expect(count('contact_messages')).toEqual({ n: 0 })
    expect(count('takedown_requests')).toEqual({ n: 0 })
    expect(count('email_outbox')).toEqual({ n: 0 })
  })
})
