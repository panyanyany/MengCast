import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { describe, expect, it } from 'vitest'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import { createAdminUserQueryRoutes } from '../../src/server/admin-routes/users'
import { adminUserRoutes } from '../../src/server/platform/workers-admin-users-routes'
import { createD1AdminUserQueryStore, createPostgresAdminUserQueryStore } from '../../src/server/platform/database/admin-user-query-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import { createD1CreditTransactions } from '../../src/server/platform/database/d1-transactions'
import { createPostgresCreditTransactions } from '../../src/server/platform/database/postgres-transactions'
import type { AppContext, UserRow } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const origin = 'http://localhost'
/** 身份由真实原生会话加载；PG宿主不提供Env.DB，默认D1路由另作验证。 */
async function setup(backend: BusinessBackend, legacy = false) {
  const h = await createBusinessHarness(backend)
  await h.database.execute("INSERT INTO users(id,email,role,created_at) VALUES ('admin','admin@example.com','admin','2024'),('normal','normal@example.com','user','2025'),('deleted','deleted@example.com','user','2027')")
  await h.database.execute("UPDATE users SET status='deleted' WHERE id='deleted'")
  await h.seed({ userId: 'target', orderId: 'order', generationId: 'gen' })
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  for (const userId of ['admin', 'normal']) await sessions.create({ id: await sha256Hex(userId), userId,
    expiresAt: '2099', createdAt: '2026', userAgent: null, ip: null })
  const transactions = h.d1 ? createD1CreditTransactions(h.d1) : createPostgresCreditTransactions(h.pool!)
  for (const [userId, delta] of [['target', 5], ['normal', 10]] as const) await transactions.execute({ accountIds: [userId], steps: [{ kind: 'ledger', entry: {
    userId, delta, reason: 'admin_adjust', idempotencyKey: `fixture:user-http:${userId}`,
  } }] })
  const store = h.d1 ? createD1AdminUserQueryStore(h.d1) : createPostgresAdminUserQueryStore(h.pool!)
  let original: unknown, caught: unknown
  const list = store.listUsers, detail = store.findUserDetail
  store.listUsers = async filter => { try { return await list(filter) } catch (error) { original = error; throw error } }
  store.findUserDetail = async id => { try { return await detail(id) } catch (error) { original = error; throw error } }
  const host = new Hono<AppContext>()
  host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
    (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  host.use('*', async (c, next) => {
    c.set('authentication', { sessions, signup, adminEmails: [], readLoginSettings: async () => ({ signupBonusCredits: 0, signupBonusValidDays: 0, referralRewardCredits: 0 }) })
    if (c.req.method !== 'GET' && c.req.header('origin') !== origin) throw new ApiError(403, 'bad_origin')
    c.set('user', await loadSessionUser(c))
    await next()
  })
  host.route('/admin', legacy ? adminUserRoutes : createAdminUserQueryRoutes<AppContext>(store))
  const request = (path: string, user = 'admin') => host.request(origin + '/admin' + path, { headers: { cookie: user ? `sid=${user}` : '' } },
    (legacy ? { APP_ENV: 'development', DB: h.d1 } : { APP_ENV: 'development' }) as Env)
  const users = async (query = '') => (await (await request('/users' + query)).json() as { users: (UserRow & { paid_orders: number })[] }).users
  return { ...h, request, users, original: () => original, caught: () => caught }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}后台用户只读HTTP`, () => {
  it('真实管理员列表、过滤排序及实时元信息；deleted仍可查看，数据无启动快照', async () => {
    const h = await setup(backend)
    try {
      expect((await h.users()).map(row => row.id)).toEqual(['deleted', 'target', 'normal', 'admin'])
      expect((await h.users('?sort=credits')).map(row => row.id)).toEqual(['normal', 'target', 'deleted', 'admin'])
      await h.database.execute("UPDATE users SET last_login_at='2030' WHERE id='target'")
      expect((await h.users('?sort=login'))[0]).toMatchObject({ id: 'target', last_login_at: '2030', credits: 5, paid_orders: 0 })
      await h.database.execute("UPDATE orders SET status='refunded',paid_amount_cents=100,refunded_amount_cents=25 WHERE id='order'")
      expect(await h.users('?q=%20TARGET%20&status=active&role=user&paying=1')).toMatchObject([{ id: 'target', paid_orders: 1 }])
      expect(await h.users('?q=%27%20OR%201%3D1%20--')).toEqual([])
      expect((await h.users('?sort=constructor')).map(row => row.id)).toEqual(['deleted', 'target', 'normal', 'admin'])
      const deleted = await h.request('/users/deleted')
      expect(deleted.status).toBe(200)
      expect(await deleted.json()).toMatchObject({ user: { id: 'deleted', status: 'deleted' }, orders: [], generations: [] })
      for (const id of ['missing', encodeURIComponent("target' OR 1=1 --")]) {
        const response = await h.request('/users/' + id)
        expect(response.status).toBe(404)
        expect(await response.json()).toEqual({ error: 'not_found' })
      }
    } finally { await h.close() }
  })
  it('保留50条分页、page下限与未知排序默认语义', async () => {
    const h = await setup(backend)
    try {
      for (let i = 0; i < 51; i++) await h.database.execute(`INSERT INTO users(id,email,created_at) VALUES (${h.d1 ? '?,?,?' : '$1,$2,$3'})`,
        [`page-${i}`, `page-${i}@example.com`, `2030-01-01T00:00:${String(i).padStart(2, '0')}`])
      expect(await h.users('?page=0')).toHaveLength(50)
      expect((await h.users('?page=2')).map(row => row.id)).toEqual(['page-0', 'deleted', 'target', 'normal', 'admin'])
      expect(await h.users('?page=3')).toEqual([])
    } finally { await h.close() }
  })
  it('详情保留八类数据，生成复用公开映射并提供管理员errorMessage，隐私键不泄露', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute("UPDATE generations SET status='succeeded',output_r2_key='private/output',provider_meta='private-provider',share_poster_key='private/poster',error_message='diagnostic',completed_at='2026-10-27' WHERE id='gen'")
      const response = await h.request('/users/target')
      expect(response.status).toBe(200)
      const body = await response.json() as Record<string, unknown> & { generations: Record<string, unknown>[] }
      expect(Object.keys(body).sort()).toEqual(['user', 'orders', 'ledger', 'grants', 'generations', 'spend', 'generationStats', 'audit', 'subscriptions'].sort())
      expect(body).toMatchObject({ user: { id: 'target', credits: 5 }, orders: [{ id: 'order' }], ledger: [{ delta: 5 }], grants: [{ remaining: 5 }],
        spend: [], generationStats: [{ status: 'succeeded', n: 1, credits: 10 }], audit: [], subscriptions: [] })
      expect(body.generations[0]).toMatchObject({ id: 'gen', errorMessage: 'diagnostic', videoUrl: '/api/generations/gen/video', refunded: false })
      expect(Object.keys(body.generations[0]).sort()).toEqual(['id', 'templateId', 'durationId', 'durationSeconds', 'creditsCost', 'status', 'errorCode', 'refunded', 'createdAt', 'completedAt', 'videoUrl', 'expired', 'removed', 'expiresAt', 'shareId', 'errorMessage'].sort())
      expect(JSON.stringify(body.generations)).not.toContain('private')
    } finally { await h.close() }
  })
  it('匿名401/普通403先于查询，即使真实查询库故障；管理员500保留原错至HTTP边界', async () => {
    const h = await setup(backend)
    try {
      const before = await h.database.query('SELECT * FROM users ORDER BY id')
      const sessions = await h.database.query('SELECT * FROM sessions ORDER BY id')
      await h.database.execute('ALTER TABLE orders RENAME TO unavailable_orders')
      for (const path of ['/users', '/users/target']) {
        expect((await h.request(path, '')).status).toBe(401)
        expect((await h.request(path, 'normal')).status).toBe(403)
        const response = await h.request(path)
        expect(response.status).toBe(500)
        expect(await response.json()).toEqual({ error: 'internal_error' })
        expect(h.caught()).toBe(h.original())
        expect((h.caught() as Error).stack).toBeTruthy()
      }
      expect(await h.database.query('SELECT * FROM users ORDER BY id')).toEqual(before)
      expect(await h.database.query('SELECT * FROM sessions ORDER BY id')).toEqual(sessions)
      expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
    } finally { await h.close() }
  })
})
it('默认D1管理员路由每请求装配原生只读能力', async () => {
  const h = await setup('d1', true)
  try {
    expect((await h.users()).map(row => row.id)).toEqual(['deleted', 'target', 'normal', 'admin'])
    expect((await h.request('/users/target')).status).toBe(200)
    expect((await h.request('/users', 'normal')).status).toBe(403)
    await h.database.execute("UPDATE users SET email='changed@example.com' WHERE id='target'")
    expect(await (await h.request('/users/target')).json()).toMatchObject({ user: { email: 'changed@example.com' } })
  } finally { await h.close() }
})
