import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { createAdminTakedownQueryRoutes } from '../../src/server/admin-routes/takedowns'

import { describe, expect, it } from 'vitest'
import { createD1AdminTakedownQueryStore, createPostgresAdminTakedownQueryStore } from '../../src/server/platform/database/admin-takedown-query-store'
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
  await h.seed({ userId: 'owner', orderId: 'order', generationId: 'job' })
  await h.database.execute("UPDATE generations SET output_r2_key='private/output',removed_at='2026' WHERE id='job'")
  for (const [id, generation, status, due, created] of [['t1', 'job', 'open', '2023', '2020'], ['t2', null, 'open', '2021', '2022'], ['t3', null, 'removed', '2020', '2023']]) {
    const p = (i: number) => h.d1 ? '?' : `$${i}`
    await h.database.execute(`INSERT INTO takedown_requests(id,reporter_name,reporter_email,content_ref,generation_id,reason,status,due_at,created_at) VALUES (${Array.from({ length: 9 }, (_, i) => p(i + 1)).join(',')})`, [id, 'reporter', 'reporter@example.com', 'ref', generation, 'other', status, due, created])
  }
  const store = h.d1 ? createD1AdminTakedownQueryStore(h.d1) : createPostgresAdminTakedownQueryStore(h.pool!)
  let original: unknown, caught: unknown, stack: string | undefined, calls = 0
  // 只观测原生能力抛出的同一个错误对象，宿主不得替换未知错误。
  const observe = <T extends object>(store: T): T => new Proxy(store, { get(target, key) {
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? async (...args: unknown[]) => {
      calls++
      try { return await value.apply(target, args) } catch (error) { original = error; stack = error instanceof Error ? error.stack : undefined; throw error }
    } : value
  } })
  const host = new Hono<AppContext>()
  host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' }, (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  host.use('*', async (c, next) => {
    c.set('authentication', { sessions, signup, adminEmails: [], readLoginSettings: async () => ({ signupBonusCredits: 0, signupBonusValidDays: 0, referralRewardCredits: 0 }) })
    if (c.req.method === 'POST' && c.req.header('origin') !== origin) throw new ApiError(403, 'bad_origin')
    c.set('user', await loadSessionUser(c)); await next()
  })
  host.route('/admin', defaults ? adminRoutes : createAdminTakedownQueryRoutes<AppContext>({ store: observe(store) }))
  const request = (path = '/takedowns', method = 'GET', body: unknown = {}, user = 'admin', requestOrigin = origin) => host.request(`${origin}/admin${path}`, {
    method, headers: { cookie: user ? `sid=${user}` : '', origin: requestOrigin, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
  }, (defaults ? { APP_ENV: 'development', DB: h.d1 } : {}) as unknown as Env)
  return { ...h, request, error: () => ({ original, caught, stack }), calls: () => calls }
}

for (const backend of ['d1', 'postgres'] as const) describe(`${backend}举报只读HTTP`, () => {
  it('鉴权先于原生查询，即使表不可用匿名401普通403也零查询', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE takedown_requests RENAME TO unavailable_table')
      expect((await h.request(undefined, undefined, undefined, '')).status).toBe(401)
      expect((await h.request(undefined, undefined, undefined, 'member')).status).toBe(403)
      expect(h.calls()).toBe(0)
    } finally { await h.close() }
  })
  it('管理员默认open按due排序，完整字段与LEFT关联数字0/1，筛选分页保持', async () => {
    const h = await setup(backend)
    try {
      const response = await h.request(); expect(response.status).toBe(200)
      const { takedowns } = await response.json() as { takedowns: Array<Record<string, unknown>> }
      expect(takedowns.map(row => row.id)).toEqual(['t2', 't1'])
      expect(takedowns[0]).toMatchObject({ generation_id: null, generation_status: null, generation_removed_at: null, has_output: 0, owner_email: null })
      const raw = await h.database.first<Record<string, unknown>>("SELECT * FROM takedown_requests WHERE id='t1'")
      expect(takedowns[1]).toEqual({ ...raw, generation_status: 'queued', generation_removed_at: '2026', has_output: 1, owner_email: 'owner@example.com' })
      expect(JSON.stringify(takedowns)).not.toContain('private/output')
      expect(await (await h.request('/takedowns?page=2')).json()).toEqual({ takedowns: [] })
      expect(await (await h.request('/takedowns?status='+encodeURIComponent("open' OR 1=1 --"))).json()).toEqual({ takedowns: [] })
      expect(await (await h.request('/takedowns?status=removed')).json()).toMatchObject({ takedowns: [{ id: 't3' }] })
    } finally { await h.close() }
  })
  it('合法origin的POST resolve仍404，原生查询入口不挂D1写fallback', async () => {
    const h = await setup(backend)
    try {
      const before = await h.database.query('SELECT * FROM takedown_requests ORDER BY id')
      expect((await h.request('/takedowns/t1/resolve', 'POST', { action: 'reject', note: 'reason' })).status).toBe(404)
      expect(h.calls()).toBe(0)
      expect(await h.database.query('SELECT * FROM takedown_requests ORDER BY id')).toEqual(before)
      expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
    } finally { await h.close() }
  })
  it('真实原生查询错误500保原对象stack，不返回空数组', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE generations RENAME TO unavailable_table')
      expect((await h.request()).status).toBe(500)
      expect(h.error().caught).toBeInstanceOf(Error); expect(h.error().caught).toBe(h.error().original)
      expect((h.error().caught as Error).stack).toBe(h.error().stack); expect(h.error().stack).toBeTruthy()
    } finally { await h.close() }
  })
})
it('默认Workers装配D1查询与持久决议动作入口', async () => {
  const h = await setup('d1', true)
  try {
    expect(await (await h.request()).json()).toMatchObject({ takedowns: [{ id: 't2' }, { id: 't1', has_output: 1 }] })
    const response = await h.request('/takedowns/missing/resolve', 'POST', { action: 'reject', note: 'reason' })
    expect(response.status).toBe(404); expect(await response.json()).toEqual({ error: 'not_found' })
    expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
  } finally { await h.close() }
})
