import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { expect, it } from 'vitest'
import { createNativeAdminQueries } from '../../src/server/platform/native-admin-queries'
import { createAdminUserQueryRoutes } from '../../src/server/admin-routes/users'

import { createAdminOrderQueryRoutes } from '../../src/server/admin-routes/orders'

import { createAdminGenerationQueryRoutes } from '../../src/server/admin-routes/generations'

import { createAdminTakedownQueryRoutes } from '../../src/server/admin-routes/takedowns'

import { createAdminOperationsRoutes } from '../../src/server/admin-routes/operations'

import { createAdminReportRoutes } from '../../src/server/reports'
import { createAdminReferralRoutes } from '../../src/server/referrals'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { readSessionUser } from '../../src/server/accounts/session-request'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { setupInitialSubmission } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { createAccountS3Fixture } from './native-account-s3-fixture'

/** 真会话/PG/S3运输，只挂本叶完整能力，不构造其余后台假依赖。 */
async function setup() {
  const h = await setupInitialSubmission('postgres', false)
  let s3: Awaited<ReturnType<typeof createAccountS3Fixture>> | undefined
  try {
    s3 = await createAccountS3Fixture()
    await h.database.execute("INSERT INTO users(id,email,role,created_at) VALUES ('admin','admin@example.test','admin','2020')")
    const sessions = createPostgresSessionStore(h.pool!)
    for (const id of ['admin', 'owner']) await sessions.create({ id: await sha256Hex(id), userId: id, expiresAt: '2099',
      createdAt: '2026', userAgent: null, ip: null })
    await h.database.execute("INSERT INTO contact_messages(id,email,topic,message,status,created_at) VALUES ('message','owner@example.test','help','private','open','2020')")
    await h.database.execute("UPDATE generations SET output_r2_key='outputs/admin-preview' WHERE id='generation'")
    await s3.storage.put('outputs/admin-preview', new Response('actual-preview').body!, 'video/mp4'); s3.requests.length = 0
    const deps = createNativeAdminQueries({ pool: h.pool!, storage: s3.storage }), app = new Hono<AppContext>()
    let caught: unknown
    app.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
      (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
    app.use('*', async (c, next) => {
      c.set('user', await readSessionUser(c.req.raw, { sessions, cookieName: 'sid', now: '2026-10-29T00:00:00.000Z' }))
      Object.defineProperty(c, 'env', { get() { throw new Error('Native admin must not read Env') } })
      await next()
    })
    app.route('/', createAdminUserQueryRoutes<AppContext>(deps.users.query)); app.route('/', createAdminOrderQueryRoutes<AppContext>(deps.orders.query))
    app.route('/', createAdminGenerationQueryRoutes<AppContext>(deps.generations.query)); app.route('/', createAdminTakedownQueryRoutes<AppContext>(deps.takedowns.query))
    app.route('/', createAdminReportRoutes<AppContext>(deps.reports)); app.route('/', createAdminReferralRoutes<AppContext>(deps.referrals))
    app.route('/', createAdminOperationsRoutes<AppContext>(deps.operations))
    const storage = s3
    return { h, s3: storage, deps, caught: () => caught,
      request(path: string, user: string | null = 'admin', init: RequestInit = {}) {
        const headers = new Headers(init.headers); if (user) headers.set('cookie', `sid=${user}`)
        return Promise.resolve(app.request(`http://localhost${path}`, { ...init, headers }))
      },
      async snapshot(): Promise<Record<string, Record<string, unknown>[]>> {
        return { ...await recoveryStoreSnapshot(h), contact_messages: await h.database.query<Record<string, unknown>>('SELECT * FROM contact_messages ORDER BY id'),
          generation_submissions: await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage'),
          generation_scene_files: await h.database.query<Record<string, unknown>>('SELECT * FROM generation_scene_files ORDER BY generation_id') }
      }, async close() { try { await storage.close() } finally { await h.close() } } }
  } catch (error) {
    try { try { await s3?.close() } finally { await h.close() } }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Admin fixture setup and cleanup failed', { cause: cleanupError }) }
    throw error
  }
}
const paths = ['/users', '/users/owner', '/orders', '/reports', '/orders.csv', '/referrals', '/generations', '/takedowns', '/messages', '/payment-events', '/audit']
it('真实admin读取全部本叶协议，匿名/普通用户拒绝，完整20表不写', async () => {
  const f = await setup()
  try {
    const before = await f.snapshot(); expect(Object.keys(before)).toHaveLength(20)
    for (const path of paths) {
      expect((await f.request(path, null)).status).toBe(401); expect((await f.request(path, 'owner')).status).toBe(403)
      const response = await f.request(path); expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain(path.endsWith('.csv') ? 'text/csv' : 'application/json')
    }
    const users = await (await f.request('/users?q=owner@example.test')).json() as { users: { id: string }[] }
    expect(users.users.map(row => row.id)).toEqual(['owner'])
    const generations = await (await f.request('/generations?q=generation')).json() as { generations: { id: string }[] }
    expect(generations.generations.map(row => row.id)).toEqual(['generation'])
    expect(await f.snapshot()).toEqual(before); expect(f.s3.requests).toEqual([])
  } finally { await f.close() }
})
it('管理员真实SDK视频Range/HEAD，保字节状态与private no-store，普通用户无物理读取', async () => {
  const f = await setup()
  try {
    const before = await f.snapshot()
    expect((await f.request('/generations/generation/video', 'owner')).status).toBe(403); expect(f.s3.requests).toEqual([])
    const response = await f.request('/generations/generation/video', 'admin', { headers: { range: 'bytes=1-3' } })
    expect(response.status).toBe(206); expect(await response.text()).toBe('ctu')
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    const head = await f.request('/generations/generation/video', 'admin', { method: 'HEAD' })
    expect(head.status).toBe(200); expect(await head.text()).toBe(''); expect(f.s3.requests.every(r => r.signed)).toBe(true)
    expect(await f.snapshot()).toEqual(before)
  } finally { await f.close() }
})
it('留言真实状态与审计原子提交；实际PG尾错回滚且不读取Env', async () => {
  const f = await setup()
  try {
    const before = await f.snapshot()
    await f.h.database.execute("CREATE FUNCTION reject_admin_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'admin audit failure' USING ERRCODE='23514'; END $$")
    await f.h.database.execute('CREATE TRIGGER reject_admin_audit BEFORE INSERT ON admin_audit FOR EACH ROW EXECUTE FUNCTION reject_admin_audit()')
    const change = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"status":"closed"}' }
    expect((await f.request('/messages/message/status', 'admin', change)).status).toBe(500)
    expect(f.caught()).toBeInstanceOf(Error); expect(await f.snapshot()).toEqual(before)
    await f.h.database.execute('DROP TRIGGER reject_admin_audit ON admin_audit')
    expect((await f.request('/messages/message/status', 'admin', change)).status).toBe(200)
    const after = await f.snapshot()
    expect(after.contact_messages).toEqual(before.contact_messages.map(row => ({ ...row, status: 'closed' })))
    expect(after.admin_audit).toEqual([{ id: expect.any(String), admin_user_id: 'admin', action: 'message.status', target_type: 'message',
      target_id: 'message', detail: '{"status":"closed"}', created_at: expect.any(String) }])
    for (const table of Object.keys(before).filter(k => !['contact_messages', 'admin_audit'].includes(k))) expect(after[table]).toEqual(before[table])
  } finally { await f.close() }
})
