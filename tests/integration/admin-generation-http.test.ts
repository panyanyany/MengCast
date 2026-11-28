import { createAdminGenerationQueryRoutes as workersCreateAdminGenerationQueryRoutes } from '../../src/server/platform/workers-admin-generations-routes'
import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { describe, expect, it } from 'vitest'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import { createAdminGenerationQueryRoutes } from '../../src/server/admin-routes/generations'

import { createD1AdminGenerationQueryStore, createPostgresAdminGenerationQueryStore } from '../../src/server/platform/database/admin-generation-query-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import { createD1CreditTransactions } from '../../src/server/platform/database/d1-transactions'
import { createPostgresCreditTransactions } from '../../src/server/platform/database/postgres-transactions'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const origin = 'http://localhost'
/** 每次新建流，响应内容和HTTP语义只作为外部对象边界fixture。 */
const stream = (text: string) => new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode(text)); controller.close() } })
/** 原生双库会话与查询；native不提供D1或MEDIA绑定。 */
async function setup(backend: BusinessBackend, defaults = false) {
  const h = await createBusinessHarness(backend)
  await h.seed({ userId: 'member', orderId: 'order', generationId: 'job' })
  await h.seed({ userId: 'other', orderId: 'other', generationId: 'empty' })
  await h.database.execute("INSERT INTO users(id,email,role,created_at) VALUES ('admin','admin@example.com','admin','2020')")
  await h.database.execute("UPDATE generations SET status='succeeded',output_r2_key='output/job.mp4',provider_request_id='request-job',provider_meta='{\"debug\":true}',created_at='2026-02-01' WHERE id='job'")
  await h.database.execute("UPDATE generations SET created_at='2026-01-01' WHERE id='empty'")
  const transactions = h.d1 ? createD1CreditTransactions(h.d1) : createPostgresCreditTransactions(h.pool!)
  await transactions.execute({ accountIds: ['member'], steps: [
    { kind: 'ledger', entry: { userId: 'member', delta: 10, reason: 'admin_adjust', idempotencyKey: 'fixture:admin-preview' } },
    { kind: 'ledger', entry: { userId: 'member', delta: -10, reason: 'generation', refId: 'job', idempotencyKey: 'generation:job' } },
  ] })
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  for (const id of ['admin', 'member']) await sessions.create({ id: await sha256Hex(id), userId: id, expiresAt: '2099', createdAt: '2026', userAgent: null, ip: null })
  const store = h.d1 ? createD1AdminGenerationQueryStore(h.d1) : createPostgresAdminGenerationQueryStore(h.pool!)
  let caught: unknown, original: unknown, objectError: unknown, lastRequest: Request | undefined
  const calls: Array<{ key: string; request: Request; options: { cacheControl: string } }> = []
  const bucketCalls: Array<{ key: string; options: { range: Headers; onlyIf: Headers } }> = []
  const host = new Hono<AppContext>()
  host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
    (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  host.use('*', async (c, next) => {
    c.set('authentication', { sessions, signup, adminEmails: [], readLoginSettings: async () => ({ signupBonusCredits: 0, signupBonusValidDays: 0, referralRewardCredits: 0 }) })
    c.set('user', await loadSessionUser(c)); await next()
  })
  host.route('/admin', defaults ? workersCreateAdminGenerationQueryRoutes() : createAdminGenerationQueryRoutes<AppContext>({
    store: {
      async list(filter) { try { return await store.list(filter) } catch (error) { original = error; throw error } },
      async findOutputKey(id) { try { return await store.findOutputKey(id) } catch (error) { original = error; throw error } },
    },
    async serveObject(key, request, options) {
      calls.push({ key, request, options })
      if (objectError) throw objectError
      const headers = { 'cache-control': options.cacheControl, etag: '"object"', 'accept-ranges': 'bytes', 'x-object': 'boundary' }
      if (request.headers.get('if-none-match') === '"object"') return new Response(null, { status: 304, headers })
      const range = request.headers.get('range')
      return new Response(request.method === 'HEAD' ? null : stream(range ? '234' : '0123456789'), {
        status: range ? 206 : 200, headers: { ...headers, ...(range ? { 'content-range': 'bytes 2-4/10', 'content-length': '3' } : { 'content-length': '10' }) },
      })
    },
  }))
  const bucket = { async get(key: string, options: { range: Headers; onlyIf: Headers }) {
    bucketCalls.push({ key, options })
    return { size: 10, httpEtag: '"object"', body: stream('234'), range: { offset: 2, length: 3 },
      writeHttpMetadata(headers: Headers) { headers.set('content-type', 'video/mp4') } }
  } }
  const request = (path = '/generations', user = 'admin', init: RequestInit = {}) => {
    lastRequest = new Request(`${origin}/admin${path}`, { ...init, headers: { cookie: user ? `sid=${user}` : '', ...init.headers } })
    return host.fetch(lastRequest, (defaults ? { APP_ENV: 'development', DB: h.d1, MEDIA: bucket } : {}) as unknown as Env)
  }
  return { ...h, request, calls, bucketCalls, raw: () => lastRequest, caught: () => caught, original: () => original, failObject: (error: unknown) => { objectError = error } }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}后台任务只读HTTP`, () => {
  it('匿名和普通用户GET/HEAD在坏表和对象访问之前拒绝，native工厂无POST失败入口', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE generations RENAME TO unavailable_generations')
      for (const path of ['/generations', '/generations/job/video']) for (const method of ['GET', 'HEAD']) {
        expect((await h.request(path, '', { method })).status).toBe(401)
        expect((await h.request(path, 'member', { method })).status).toBe(403)
      }
      expect((await h.request('/generations/job/fail', 'admin', { method: 'POST' })).status).toBe(404)
      expect(h.calls).toHaveLength(0)
    } finally { await h.close() }
  })
  it('跨用户列表保留完整原始排障字段，筛选分页和绑定沿原生查询', async () => {
    const h = await setup(backend)
    try {
      const response = await h.request('/generations?status=succeeded&q=REQUEST-JOB')
      expect(await response.json()).toEqual({ generations: [], revenuePerCreditCents: null })
      const rows = await h.database.query("SELECT g.*,u.email AS user_email FROM generations g JOIN users u ON u.id=g.user_id WHERE g.id='job'")
      expect(await (await h.request('/generations?q=%20MEMBER@%20')).json()).toEqual({ generations: rows, revenuePerCreditCents: null })
      expect(await (await h.request('/generations?page=2')).json()).toMatchObject({ generations: [], revenuePerCreditCents: null })
    } finally { await h.close() }
  })
  it('缺单和NULL输出为404 not_ready且不读取对象', async () => {
    const h = await setup(backend)
    try {
      for (const id of ['missing', 'empty']) {
        const response = await h.request(`/generations/${id}/video`)
        expect(response.status).toBe(404); expect(await response.json()).toEqual({ error: 'not_ready' })
      }
      expect(h.calls).toHaveLength(0)
    } finally { await h.close() }
  })
  it('Range206、HEAD与304原Request原样传入，状态头和流保留私有缓存策略', async () => {
    const h = await setup(backend)
    try {
      const range = await h.request('/generations/job/video', 'admin', { headers: { range: 'bytes=2-4', 'if-range': '"object"' } })
      expect(range.status).toBe(206); expect(await range.text()).toBe('234')
      expect(range.headers.get('content-range')).toBe('bytes 2-4/10'); expect(range.headers.get('content-length')).toBe('3')
      expect(range.headers.get('cache-control')).toBe('private, no-store'); expect(range.headers.get('x-object')).toBe('boundary')
      expect(h.calls[0]).toEqual({ key: 'output/job.mp4', request: h.raw(), options: { cacheControl: 'private, no-store' } })
      expect(h.calls[0]!.request).toBe(h.raw())
      const head = await h.request('/generations/job/video', 'admin', { method: 'HEAD' })
      expect(head.status).toBe(200); expect(await head.text()).toBe(''); expect(head.headers.get('content-length')).toBe('10')
      expect(h.calls[1]!.request).toBe(h.raw()); expect(h.calls[1]!.request.method).toBe('HEAD')
      const conditional = await h.request('/generations/job/video', 'admin', { headers: { 'if-none-match': '"object"' } })
      expect(conditional.status).toBe(304); expect(await conditional.text()).toBe(''); expect(conditional.headers.get('etag')).toBe('"object"')
      expect(conditional.headers.get('cache-control')).toBe('private, no-store'); expect(h.calls[2]!.request).toBe(h.raw())
    } finally { await h.close() }
  })
  for (const operation of ['list', 'key', 'object']) it(`${operation}原错误对象stack穿透500`, async () => {
    const h = await setup(backend)
    try {
      const externalError = new Error('object unavailable')
      if (operation === 'object') h.failObject(externalError)
      else await h.database.execute('ALTER TABLE generations RENAME TO unavailable_generations')
      const response = await h.request(operation === 'list' ? '/generations' : '/generations/job/video')
      expect(response.status).toBe(500); expect(await response.json()).toEqual({ error: 'internal_error' })
      expect(h.caught()).toBe(operation === 'object' ? externalError : h.original()); expect((h.caught() as Error).stack).toBeTruthy()
    } finally { await h.close() }
  })
})
it('默认Workers逐请求D1和serveR2Object装配，Range头传给R2边界', async () => {
  const h = await setup('d1', true)
  try {
    expect(await (await h.request()).json()).toMatchObject({ generations: [{ id: 'job' }, { id: 'empty' }], revenuePerCreditCents: null })
    const response = await h.request('/generations/job/video', 'admin', { headers: { range: 'bytes=2-4' } })
    expect(response.status).toBe(206); expect(await response.text()).toBe('234')
    expect(response.headers.get('cache-control')).toBe('private, no-store'); expect(response.headers.get('content-type')).toBe('video/mp4')
    expect(h.bucketCalls[0]!.options.range).toBe(h.raw()!.headers); expect(h.bucketCalls[0]!.options.onlyIf).toBe(h.raw()!.headers)
  } finally { await h.close() }
})
