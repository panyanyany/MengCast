import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { app } from '#/server/app'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

const ORIGIN = 'http://localhost'
const endpoints = ['subscription-grants', 'sweep', 'expire-credits', 'emails', 'takedown-reminders',
  'dead-letter', 'mock-finish', 'reconcile-sweep', 'health-check', 'backup']

describe('开发维护 HTTP 边界', () => {
  let sqlite: DatabaseSync
  let env: Env
  let cookie: string
  const external = vi.fn(() => { throw new Error('维护拒绝请求不得触及外部依赖') })
  // 经真实 app、会话和 SQLite 执行；外部存储、邮件与队列仅设置禁止调用的边界。
  const request = (endpoint: string, body: unknown = {}, headers = {}, auth = cookie, origin = ORIGIN) =>
    app.request(`${origin}/api/dev/${endpoint}`, { method: endpoint.startsWith('emails') ? 'GET' : 'POST',
      headers: { origin, cookie: auth, 'content-type': 'application/json', ...headers },
      ...(endpoint.startsWith('emails') ? {} : { body: JSON.stringify(body) }) }, env)
  beforeEach(async () => {
    sqlite = new DatabaseSync(':memory:')
    migrate(sqlite)
    external.mockClear()
    env = { DB: d1Shim(sqlite), KV: kvShim(), APP_ENV: 'development', SITE_URL: ORIGIN,
      ADMIN_EMAILS: '', SESSION_SECRET: 'test-session-secret-0123456789abcdef',
      MEDIA: { put: external, get: external, head: external, list: external, delete: external },
      EMAIL: { send: external }, VIDEO_QUEUE: { send: external } } as unknown as Env
    const login = await app.request(`${ORIGIN}/api/auth/dev-login`, { method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'owner@example.com' }) }, env)
    expect(login.status).toBe(200)
    cookie = login.headers.get('set-cookie')!.split(';')[0]!
  })
  afterEach(() => sqlite.close())

  for (const mode of ['production', 'staging'] as const) {
    it.each(endpoints)(`${mode} 的 %s 隐藏且不产生副作用`, async (endpoint) => {
      env.APP_ENV = mode
      const before = sqlite.prepare('SELECT total_changes() AS n').get()
      const response = await request(endpoint, { days: 1, hours: 1, minutes: 1, takedownId: 'report', generationId: 'gen' })
      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({ error: 'not_found' })
      expect(sqlite.prepare('SELECT total_changes() AS n').get()).toEqual(before)
      expect(external).not.toHaveBeenCalled()
    })
  }
  it.each([
    { 'x-forwarded-for': '203.0.113.1' }, { forwarded: 'for=203.0.113.1' }, { 'cf-connecting-ip': '203.0.113.1' },
  ])('代理请求拒绝全部维护入口：%j', async (headers) => {
    for (const endpoint of endpoints) expect((await request(endpoint, {}, headers)).status).toBe(404)
    expect(external).not.toHaveBeenCalled()
  })
  it('公网主机拒绝，非同源 POST 保留公共 CSRF', async () => {
    for (const endpoint of endpoints) expect((await request(endpoint, {}, {}, cookie, 'https://public.example')).status).toBe(404)
    expect((await request('backup', {}, { origin: 'https://other.example' })).status).toBe(403)
    expect(external).not.toHaveBeenCalled()
  })
  it.each(['subscription-grants', 'sweep', 'expire-credits', 'dead-letter', 'mock-finish', 'reconcile-sweep'])(
    '%s 本机仍要求登录', async (endpoint) => {
      expect((await request(endpoint, {}, {}, '')).status).toBe(401)
      expect(external).not.toHaveBeenCalled()
    })
  it.each([
    ['subscription-grants', { days: -1 }, 'invalid_days'], ['sweep', { days: '1' }, 'invalid_days'],
    ['expire-credits', {}, 'invalid_days'], ['reconcile-sweep', { minutes: -1 }, 'invalid_minutes'],
    ['mock-finish', { polls: 6 }, 'invalid_polls'], ['takedown-reminders', { hours: 1 }, 'invalid_request'],
    ['health-check', { since: 'invalid' }, 'invalid_since'], ['emails', {}, 'filter_required'],
  ])('%s 保留参数校验', async (endpoint, body, error) => {
    const response = await request(String(endpoint), body)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error })
    expect(external).not.toHaveBeenCalled()
  })
  it('本机直连可以执行空清理、补发与积分到期，外来任务不能进入死信', async () => {
    for (const endpoint of ['subscription-grants', 'sweep', 'expire-credits']) {
      expect((await request(endpoint, { days: 0 })).status).toBe(200)
    }
    expect((await request('dead-letter', { generationId: 'foreign-generation' })).status).toBe(404)
    const emails = await request('emails?to=OWNER%40EXAMPLE.COM')
    expect(emails.status).toBe(200)
    expect(await emails.json()).toEqual({ emails: [] })
    expect(external).not.toHaveBeenCalled()
  })
})
