import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { describe, expect, it } from 'vitest'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import { createAdminUserMutationRoutes } from '../../src/server/admin-routes/users'
import { adminUserRoutes } from '../../src/server/platform/workers-admin-users-routes'
import { createD1AdminUserMutationStore } from '../../src/server/platform/database/d1-admin-user-mutation-store'
import { createPostgresAdminUserMutationStore } from '../../src/server/platform/database/postgres-admin-user-mutation-store'
import { createD1AdminAdjustmentStore } from '../../src/server/platform/database/d1-admin-credit-store'
import { createPostgresAdminAdjustmentStore } from '../../src/server/platform/database/postgres-admin-credit-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const origin = 'http://localhost'
/** 默认D1和原生宿主共用真实会话，不预填用户身份。 */
async function setup(backend: BusinessBackend = 'd1', native = false) {
  const h = await createBusinessHarness(backend)
  await h.database.execute("INSERT INTO users(id,email,role,created_at) VALUES ('admin','admin@example.com','admin','2026'),('target','target@example.com','user','2026'),('other','other@example.com','user','2026'),('deleted','deleted@example.com','user','2026')")
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  for (const [id, userId] of [['admin', 'admin'], ['target', 'target'], ['target2', 'target'], ['other', 'other'], ['deleted', 'deleted']])
    await sessions.create({ id: await sha256Hex(id), userId, expiresAt: '2099', createdAt: '2026', userAgent: null, ip: null })
  await h.database.execute("UPDATE users SET status='deleted' WHERE id='deleted'")
  const mutations = h.d1 ? createD1AdminUserMutationStore(h.d1) : createPostgresAdminUserMutationStore(h.pool!)
  const adjustment = h.d1 ? createD1AdminAdjustmentStore(h.d1) : createPostgresAdminAdjustmentStore(h.pool!)
  let caught: unknown, original: unknown
  const setStatus = mutations.setStatus, setRole = mutations.setRole, adjust = adjustment.adjust
  mutations.setStatus = async c => { try { return await setStatus(c) } catch (error) { original = error; throw error } }
  mutations.setRole = async c => { try { return await setRole(c) } catch (error) { original = error; throw error } }
  adjustment.adjust = async c => { try { return await adjust(c) } catch (error) { original = error; throw error } }
  const host = new Hono<AppContext>()
  host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
    (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  host.use('*', async (c, next) => {
    c.set('authentication', { sessions, signup, adminEmails: [], readLoginSettings: async () => ({ signupBonusCredits: 0, signupBonusValidDays: 0, referralRewardCredits: 0 }) })
    if (c.req.header('origin') !== origin) throw new ApiError(403, 'bad_origin')
    c.set('user', await loadSessionUser(c))
    await next()
  })
  host.route('/admin', native ? createAdminUserMutationRoutes<AppContext>({ mutations, adjustment }) : adminUserRoutes)
  const request = (id: string, action: string, body: unknown, user = 'admin', requestOrigin = origin) => host.request(`${origin}/admin/users/${id}/${action}`, {
    method: 'POST', headers: { origin: requestOrigin, cookie: user ? `sid=${user}` : '', 'content-type': 'application/json' }, body: JSON.stringify(body),
  }, (native ? { APP_ENV: 'development' } : { APP_ENV: 'development', DB: h.d1 }) as Env)
  return { ...h, request, caught: () => caught, original: () => original }
}
/** 比较全部相关行，避免审计或会话副作用被局部状态断言遗漏。 */
async function snapshot(h: Awaited<ReturnType<typeof setup>>) {
  return Promise.all(['users', 'sessions', 'admin_audit'].map(table => h.database.query(`SELECT * FROM ${table} ORDER BY id`)))
}
describe('旧默认D1用户写HTTP回归', () => {
  for (const id of ['missing', 'deleted']) for (const action of ['status', 'role']) it(`${id}/${action}必须404且无写`, async () => {
    const h = await setup()
    try {
      const before = await snapshot(h)
      const response = await h.request(id, action, action === 'status' ? { status: 'banned' } : { role: 'admin' })
      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({ error: 'not_found' })
      expect(await snapshot(h)).toEqual(before)
    } finally { await h.close() }
  })
  for (const action of ['status', 'role']) it(`${action}尾审计CHECK失败500但用户和会话必须回滚`, async () => {
    const h = await setup()
    try {
      await h.database.execute('CREATE TABLE audit_guard(ok INTEGER CONSTRAINT user_http_check CHECK(ok=1))')
      await h.database.execute('CREATE TRIGGER audit_tail BEFORE INSERT ON admin_audit BEGIN INSERT INTO audit_guard VALUES(0); END')
      const before = await snapshot(h)
      const response = await h.request('target', action, action === 'status' ? { status: 'banned' } : { role: 'admin' })
      expect(response.status).toBe(500)
      expect(await snapshot(h)).toEqual(before)
      expect((h.caught() as Error).stack).toBeTruthy()
    } finally { await h.close() }
  })
})
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}原生用户写HTTP`, () => {
  it('真实权限/CSRF/参数与self验证按原顺序拒绝，所有状态和会话不变', async () => {
    const h = await setup(backend, true)
    try {
      const before = await snapshot(h)
      for (const [action, body] of [['status', { status: 'banned' }], ['role', { role: 'admin' }], ['credits', { delta: 5, note: 'grant' }]] as const) {
        expect((await h.request('target', action, body, '')).status).toBe(401)
        expect((await h.request('other', action, body, 'target')).status).toBe(403)
        expect((await h.request('target', action, body, 'admin', 'https://evil.test')).status).toBe(403)
      }
      for (const action of ['status', 'role']) {
        expect(await (await h.request('admin', action, {})).json()).toEqual({ error: `invalid_${action}` })
        expect(await (await h.request('admin', action, action === 'status' ? { status: 'banned' } : { role: 'admin' })).json()).toEqual({ error: 'cannot_change_self' })
        for (const id of ['missing', 'deleted']) expect((await h.request(id, action, action === 'status' ? { status: 'banned' } : { role: 'admin' })).status).toBe(404)
      }
      for (const [body, code] of [[{ delta: 0 }, 'invalid_delta'], [{ delta: 1 }, 'note_required'], [{ delta: -1, note: 'x', expiresInDays: 1 }, 'invalid_expiry']] as const)
        expect(await (await h.request('target', 'credits', body)).json()).toEqual({ error: code })
      expect(await snapshot(h)).toEqual(before)
      expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
    } finally { await h.close() }
  })
  it('角色提升与降级旧sid实时生效；封禁撤销目标全部sid且审计身份可信', async () => {
    const h = await setup(backend, true)
    try {
      const role = { role: 'admin', adminUserId: 'other', targetUserId: 'other' }
      expect((await h.request('target', 'role', role)).status).toBe(200)
      expect((await h.request('other', 'role', { role: 'user' }, 'target')).status).toBe(200)
      expect((await h.request('target', 'role', { role: 'user' })).status).toBe(200)
      expect((await h.request('other', 'role', role, 'target')).status).toBe(403)
      expect((await h.request('target', 'status', { status: 'banned' })).status).toBe(200)
      for (const sid of ['target', 'target2']) expect((await h.request('other', 'role', role, sid)).status).toBe(401)
      expect(await h.database.query("SELECT user_id FROM sessions WHERE user_id='target'")).toEqual([])
      expect((await h.database.query('SELECT id FROM sessions')).length).toBe(3)
      expect(await h.database.query('SELECT admin_user_id,action,target_id FROM admin_audit ORDER BY created_at,id')).toEqual(expect.arrayContaining([
        { admin_user_id: 'admin', action: 'user.role', target_id: 'target' }, { admin_user_id: 'target', action: 'user.role', target_id: 'other' },
        { admin_user_id: 'admin', action: 'user.ban', target_id: 'target' },
      ]))
      expect(await h.database.query('SELECT * FROM admin_audit')).toHaveLength(4)
    } finally { await h.close() }
  })
  it('补发有效期和扣减共用原生账务入口，三账一致且每次只审计一次，伪造身份无效', async () => {
    const h = await setup(backend, true)
    try {
      expect(await (await h.request('target', 'credits', { delta: 9, note: ' grant ', expiresInDays: 30, adminId: 'other', userId: 'other' })).json()).toEqual({ ok: true })
      expect(await (await h.request('target', 'credits', { delta: -2, note: 'deduct' })).json()).toEqual({ ok: true })
      expect(await h.database.first("SELECT credits FROM users WHERE id='target'")).toEqual({ credits: 7 })
      expect(await h.database.first("SELECT credits FROM users WHERE id='other'")).toEqual({ credits: 0 })
      const ledger = await h.database.query<{ delta: number; ref_id: string; idempotency_key: string }>("SELECT delta,ref_id,idempotency_key FROM credit_ledger WHERE user_id='target'")
      expect(ledger.reduce((n, row) => n + row.delta, 0)).toBe(7)
      expect(new Set(ledger.map(row => row.idempotency_key)).size).toBe(2)
      for (const row of ledger) expect(row).toMatchObject({ ref_id: 'admin', idempotency_key: expect.stringMatching(/^admin:adj_/) })
      const grants = await h.database.query<{ remaining: number; expires_at: string; created_at: string }>("SELECT remaining,expires_at,created_at FROM credit_grants WHERE user_id='target'")
      expect(grants).toHaveLength(1)
      expect(grants[0].remaining).toBe(7)
      expect(Math.abs(Date.parse(grants[0].expires_at) - Date.parse(grants[0].created_at) - 30 * 86400_000)).toBeLessThan(5000)
      const audits = await h.database.query<{ admin_user_id: string; action: string; target_id: string; detail: string }>('SELECT * FROM admin_audit')
      expect(audits).toHaveLength(2)
      for (const row of audits) expect(row).toMatchObject({ admin_user_id: 'admin', action: 'credits.adjust', target_id: 'target' })
      expect(audits.map(row => JSON.parse(row.detail).delta).sort((a, b) => a - b)).toEqual([-2, 9])
    } finally { await h.close() }
  })
  for (const kind of ['check', 'unique']) it(`真实尾审计${kind}回滚且原错误到HTTP500`, async () => {
    const h = await setup(backend, true)
    try {
      if (kind === 'check') {
        await h.database.execute('CREATE TABLE audit_guard(ok INTEGER CONSTRAINT user_http_check CHECK(ok=1))')
        if (h.d1) await h.database.execute('CREATE TRIGGER audit_tail BEFORE INSERT ON admin_audit BEGIN INSERT INTO audit_guard VALUES(0); END')
        else {
          await h.database.execute('CREATE FUNCTION audit_tail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO audit_guard VALUES(0); RETURN NEW; END $$')
          await h.database.execute('CREATE TRIGGER audit_tail BEFORE INSERT ON admin_audit FOR EACH ROW EXECUTE FUNCTION audit_tail()')
        }
      } else {
        await h.database.execute('CREATE UNIQUE INDEX user_http_unique ON admin_audit(target_id)')
        await h.database.execute("INSERT INTO admin_audit VALUES ('existing','admin','old','user','target',NULL,'2026')")
      }
      const before = await snapshot(h)
      const response = await h.request('target', 'status', { status: 'banned' })
      expect(response.status).toBe(500)
      expect(await response.json()).toEqual({ error: 'internal_error' })
      expect(h.caught()).toBe(h.original())
      expect((h.caught() as Error).stack).toBeTruthy()
      expect(await snapshot(h)).toEqual(before)
    } finally { await h.close() }
  })
})
