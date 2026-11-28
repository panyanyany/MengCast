import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { createAdminOperationsRoutes } from '../../src/server/admin-routes/operations'

import { createD1AdminOperationsStore, createPostgresAdminOperationsStore, createD1AdminMessageStateStore, createPostgresAdminMessageStateStore } from '../../src/server/platform/database/admin-operations-store'
import { describe, expect, it } from 'vitest'
import { adminRoutes } from '../../src/server/platform/workers-admin-routes'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import { readSessionUser } from '../../src/server/accounts/session-request'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const origin = 'http://localhost'
/** 使用真实会话与旧默认Workers入口证明半提交缺陷，之后同例约束新事务接线。 */
async function setup(backend: BusinessBackend, defaults = false) {
  const h = await createBusinessHarness(backend)
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  await h.database.execute("INSERT INTO users(id,email,role,created_at) VALUES ('admin','admin@example.com','admin','2020'),('member','member@example.com','user','2020')")
  for (const userId of ['admin', 'member']) await sessions.create({ id: await sha256Hex(userId), userId, expiresAt: '2099', createdAt: '2026', userAgent: null, ip: null })
  await h.database.execute("INSERT INTO contact_messages(id,email,topic,message,status,created_at) VALUES ('m1','member@example.com','help','private','open','2020')")
  const read = h.d1 ? createD1AdminOperationsStore(h.d1) : createPostgresAdminOperationsStore(h.pool!)
  const state = h.d1 ? createD1AdminMessageStateStore(h.d1) : createPostgresAdminMessageStateStore(h.pool!)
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
    c.set('user', defaults ? await loadSessionUser(c) : await readSessionUser(c.req.raw, { sessions, cookieName: 'sid' }))
    // Hono可能给缺省Env空对象；显式拒绝读取才证明原生分支无隐藏绑定访问。
    if (!defaults) Object.defineProperty(c, 'env', { get() { throw new Error('Native HTTP must not read Env') } })
    await next()
  })
  host.route('/admin', defaults ? adminRoutes : createAdminOperationsRoutes<AppContext>({ read: observe(read), state: observe(state) }))
  // 原生请求完全省略Env参数；旧默认Workers路径仍传实际D1绑定。
  const request = (path = '/messages/m1/status', method = 'POST', body: unknown = { status: 'closed' }, user = 'admin', requestOrigin = origin) => {
    const url = `${origin}/admin${path}`
    const init = { method, headers: { cookie: user ? `sid=${user}` : '', origin: requestOrigin, 'content-type': 'application/json' },
      ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) }
    return defaults ? host.request(url, init, { APP_ENV: 'development', DB: h.d1 } as unknown as Env) : host.request(url, init)
  }
  const snapshot = async (): Promise<Record<string, Record<string, unknown>[]>> => ({ ...await recoveryStoreSnapshot(h),
    generation_submissions: await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage') })
  return { ...h, request, snapshot, error: () => ({ original, caught, stack }), calls: () => calls }
}

it('旧默认D1真实HTTP尾审计CHECK失败必须回滚状态', async () => {
  const h = await setup('d1', true)
  try {
    await h.database.execute('CREATE TABLE http_operations_guard(ok INTEGER CONSTRAINT http_operations_check CHECK(ok=1))')
    await h.database.execute('CREATE TRIGGER http_operations_tail BEFORE INSERT ON admin_audit BEGIN INSERT INTO http_operations_guard VALUES(0); END')
    expect((await h.request()).status).toBe(500)
    expect(await h.database.first("SELECT status FROM contact_messages WHERE id='m1'")).toEqual({ status: 'open' })
    expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
  } finally { await h.close() }
})

for (const backend of ['d1', 'postgres'] as const) describe(`${backend}运营管理HTTP原生接线`, () => {
  it('四路由逐一拒绝匿名和普通用户，CSRF及非法状态拒绝先于能力且零写入', async () => {
    const h = await setup(backend)
    try {
      for (const [path, method] of [['/messages', 'GET'], ['/payment-events', 'GET'], ['/audit', 'GET'], ['/messages/m1/status', 'POST']]) {
        expect((await h.request(path, method, {}, '')).status).toBe(401)
        expect((await h.request(path, method, {}, 'member')).status).toBe(403)
      }
      expect((await h.request(undefined, undefined, undefined, 'admin', 'https://other.example')).status).toBe(403)
      const invalid = await h.request(undefined, undefined, { status: 'invalid' })
      expect(invalid.status).toBe(400); expect(await invalid.json()).toEqual({ error: 'invalid_status' })
      expect(h.calls()).toBe(0)
      expect(await h.database.first("SELECT status FROM contact_messages WHERE id='m1'")).toEqual({ status: 'open' })
      expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
    } finally { await h.close() }
  })
  it('状态关闭/重复/重开和missing都成功审计，忽略body伪造身份和时间', async () => {
    const h = await setup(backend)
    try {
      for (const status of ['closed', 'closed', 'open']) expect((await h.request(undefined, undefined, { status, adminUserId: 'forged', now: 'forged', auditId: 'forged' })).status).toBe(200)
      expect((await h.request('/messages/missing/status')).status).toBe(200)
      const entries = await h.database.query<{ id: string; admin_user_id: string; created_at: string; target_id: string; detail: string }>('SELECT * FROM admin_audit ORDER BY created_at,id')
      expect(entries).toHaveLength(4); expect(new Set(entries.map(row => row.id)).size).toBe(4)
      for (const row of entries) { expect(row.id).toMatch(/^aud_/); expect(row.admin_user_id).toBe('admin'); expect(row.created_at).not.toBe('forged') }
      expect(entries.map(row => JSON.parse(row.detail).status).sort()).toEqual(['closed', 'closed', 'closed', 'open'])
      expect(entries.filter(row => row.target_id === 'missing')).toHaveLength(1)
      expect(await h.database.first("SELECT status FROM contact_messages WHERE id='m1'")).toEqual({ status: 'open' })
    } finally { await h.close() }
  })
  it('消息默认open/筛选/固定50分页，事件摘要不泄露payload，审计LEFT JOIN原email及null', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute("INSERT INTO contact_messages(id,email,topic,message,status,created_at) VALUES('m2','other@example.com','other','other-body','closed','2021')")
      await h.database.execute("INSERT INTO payment_events(id,provider,event_id,event_type,status,payload,created_at) VALUES('e1','mock','external','payment','failed','private-provider-payload','2020')")
      await h.database.execute("INSERT INTO admin_audit VALUES('a1','admin','test','message','m1',NULL,'2021'),('a2','missing','test','message','m1','raw-detail','2020')")
      const data = async (path: string) => { const r = await h.request(path, 'GET'); expect(r.status).toBe(200); return await r.json() as Record<string, Array<Record<string, unknown>>> }
      expect((await data('/messages')).messages!.map(row => row.id)).toEqual(['m1'])
      expect((await data('/messages?status=closed')).messages![0]).toMatchObject({ id: 'm2', message: 'other-body' })
      expect((await data('/messages?page=2')).messages).toEqual([])
      expect((await data('/messages?status='+encodeURIComponent("open' OR 1=1 --"))).messages).toEqual([])
      const events = (await data('/payment-events')).events!
      expect(events[0]).toEqual({ id: 'e1', provider: 'mock', event_id: 'external', event_type: 'payment', order_id: null, status: 'failed', error: null, created_at: '2020' })
      expect((await data('/payment-events?status=processed')).events).toEqual([])
      expect((await data('/payment-events?status=')).events).toEqual(events)
      expect((await data('/audit')).entries).toMatchObject([{ id: 'a1', admin_email: 'admin@example.com' }, { id: 'a2', admin_email: null, detail: 'raw-detail' }])
    } finally { await h.close() }
  })
  for (const kind of ['check', 'unique'] as const) it(`实际尾审计${kind}返回500原错误且状态审计全退`, async () => {
    const h = await setup(backend)
    try {
      if (kind === 'unique') {
        await h.database.execute('CREATE UNIQUE INDEX operations_audit_unique ON admin_audit(action,target_id)')
        await h.database.execute("INSERT INTO admin_audit VALUES('old','admin','message.status','message','m1',NULL,'2020')")
      } else {
        await h.database.execute('CREATE TABLE operations_guard(ok INTEGER CONSTRAINT operations_check CHECK(ok=1))')
        if (h.d1) await h.database.execute('CREATE TRIGGER operations_tail BEFORE INSERT ON admin_audit BEGIN INSERT INTO operations_guard VALUES(0); END')
        else {
          await h.database.execute('CREATE FUNCTION operations_tail_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO operations_guard VALUES(0); RETURN NEW; END $$')
          await h.database.execute('CREATE TRIGGER operations_tail BEFORE INSERT ON admin_audit FOR EACH ROW EXECUTE FUNCTION operations_tail_fn()')
        }
      }
      const before = await h.database.query('SELECT * FROM admin_audit ORDER BY id')
      const allBefore = await h.snapshot()
      expect((await h.request()).status).toBe(500)
      expect(h.error().caught).toBeInstanceOf(Error); expect(h.error().caught).toBe(h.error().original)
      expect((h.error().caught as Error).stack).toBe(h.error().stack); expect(h.error().stack).toBeTruthy()
      expect(await h.database.first("SELECT status FROM contact_messages WHERE id='m1'")).toEqual({ status: 'open' })
      expect(await h.database.query('SELECT * FROM admin_audit ORDER BY id')).toEqual(before)
      expect(await h.snapshot()).toEqual(allBefore)
    } finally { await h.close() }
  })
  for (const [path, table] of [['/messages', 'contact_messages'], ['/payment-events', 'payment_events'], ['/audit', 'admin_audit']]) it(`${path}原生表故障500保原错误不返回空列表`, async () => {
    const h = await setup(backend)
    try {
      const before = await h.snapshot()
      await h.database.execute(`ALTER TABLE ${table} RENAME TO unavailable_table`)
      expect((await h.request(path, 'GET')).status).toBe(500)
      expect(h.error().caught).toBeInstanceOf(Error); expect(h.error().caught).toBe(h.error().original)
      expect((h.error().caught as Error).stack).toBe(h.error().stack); expect(h.error().stack).toBeTruthy()
      await h.database.execute(`ALTER TABLE unavailable_table RENAME TO ${table}`)
      expect(await h.snapshot()).toEqual(before)
    } finally { await h.close() }
  })
})
