import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { createAdminRedeemQueryRoutes, createAdminRedeemRoutes } from '../../src/server/redeem'
import { registerRedeemAdminRoutes } from '../../src/server/platform/workers-redeem'
import { describe, expect, it } from 'vitest'
import { createD1AdminRedeemQueryStore, createPostgresAdminRedeemQueryStore } from '../../src/server/platform/database/admin-redeem-query-store'
import { createD1AdminRedeemStore } from '../../src/server/platform/database/d1-admin-redeem-store'
import { createPostgresAdminRedeemStore } from '../../src/server/platform/database/postgres-admin-redeem-store'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const origin = 'http://localhost'
/** 真实会话与管理事务；PG宿主无DB，默认Workers单独回归。 */
async function setup(backend: BusinessBackend, defaults = false, complete = false) {
  const h = await createBusinessHarness(backend)
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  await h.database.execute("INSERT INTO users(id,email,role,created_at) VALUES ('admin','admin@example.com','admin','2020'),('member','member@example.com','user','2020')")
  for (const userId of ['admin', 'member']) await sessions.create({ id: await sha256Hex(userId), userId, expiresAt: '2099', createdAt: '2026', userAgent: null, ip: null })
  const store = h.d1 ? createD1AdminRedeemStore(h.d1) : createPostgresAdminRedeemStore(h.pool!)
  await store.createBatch({ adminUserId: 'admin', auditId: 'a1', now: '2022', batchId: 'batch1', codes: ['ABCDEFGHJKLM', 'OTHER1'], credits: 10, maxUses: 3, creditValidDays: null, expiresAt: null, note: '=SUM(1,2)\n"quoted"' })
  await store.createBatch({ adminUserId: 'admin', auditId: 'a2', now: '2020', batchId: 'batch2', codes: ['PROMO2026'], credits: 20, maxUses: 1, creditValidDays: 30, expiresAt: '2099', note: 'MiXeD Campaign' })
  const query = h.d1 ? createD1AdminRedeemQueryStore(h.d1) : createPostgresAdminRedeemQueryStore(h.pool!)
  let caught: unknown, original: unknown, stack: string | undefined, calls = 0
  const observe = <T extends object>(value: T): T => new Proxy(value, { get(target, key) {
    const method = Reflect.get(target, key)
    return typeof method === 'function' ? async (...args: unknown[]) => {
      calls++
      try { return await method.apply(target, args) } catch (error) { original = error; stack = error instanceof Error ? error.stack : undefined; throw error }
    } : method
  } })
  const host = new Hono<AppContext>()
  host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' }, (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  host.use('*', async (c, next) => {
    c.set('authentication', { sessions, signup, adminEmails: [], readLoginSettings: async () => ({ signupBonusCredits: 0, signupBonusValidDays: 0, referralRewardCredits: 0 }) })
    if (c.req.method === 'POST' && c.req.header('origin') !== origin) throw new ApiError(403, 'bad_origin')
    c.set('user', await loadSessionUser(c)); await next()
  })
  const routes = new Hono<AppContext>()
  if (defaults) registerRedeemAdminRoutes(routes)
  else routes.route('/', complete ? createAdminRedeemRoutes<AppContext>({ query: observe(query), write: store }) : createAdminRedeemQueryRoutes<AppContext>({ store: observe(query) }))
  host.route('/admin', routes)
  const request = (path = '/redeem-codes', user = 'admin', method = 'GET') => host.request(`${origin}/admin${path}`, {
    method, headers: { cookie: user ? `sid=${user}` : '', origin },
  }, (defaults ? { APP_ENV: 'development', DB: h.d1 } : {}) as unknown as Env)
  return { ...h, store, request, calls: () => calls, error: () => ({ caught, original, stack }) }
}
const header = 'code,batch_id,credits,max_uses,used_count,credit_valid_days,expires_at,note,disabled_at,created_at'
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}兑换码读取HTTP`, () => {
  it('GET及HEAD鉴权优先于坏表和所有读取能力', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE redeem_codes RENAME TO unavailable_table')
      for (const path of ['/redeem-codes', '/redeem-codes.csv']) for (const method of ['GET', 'HEAD']) {
        expect((await h.request(path, '', method)).status).toBe(401)
        expect((await h.request(path, 'member', method)).status).toBe(403)
      }
      expect(h.calls()).toBe(0)
    } finally { await h.close() }
  })
  it('跨批次原字段及display，batch/q/page保原接口', async () => {
    const h = await setup(backend)
    try {
      const response = await h.request(); expect(response.status).toBe(200)
      const { codes } = await response.json() as { codes: Array<Record<string, unknown>> }
      expect(codes.map(row => row.code)).toEqual(['ABCDEFGHJKLM', 'OTHER1', 'PROMO2026'])
      expect(codes[0]).toEqual({ ...await h.database.first<Record<string, unknown>>("SELECT * FROM redeem_codes WHERE code='ABCDEFGHJKLM'"), display: 'ABCD-EFGH-JKLM' })
      const data = async (path: string) => await (await h.request(path)).json() as { codes: Array<{ code: string }> }
      expect((await data('/redeem-codes?q=abcd-efgh')).codes.map(row => row.code)).toEqual(['ABCDEFGHJKLM'])
      expect((await data('/redeem-codes?q=mixed&batch=batch2')).codes.map(row => row.code)).toEqual(['PROMO2026'])
      expect((await data('/redeem-codes?page=2')).codes).toEqual([])
      expect((await data('/redeem-codes?batch='+encodeURIComponent("batch1' OR 1=1 --"))).codes).toEqual([])
    } finally { await h.close() }
  })
  it('真实CSV字节BOM/CRLF及列顺序，逗号引号换行和公式保护、NULL保持', async () => {
    const h = await setup(backend)
    try {
      const response = await h.request('/redeem-codes.csv?batch=batch1')
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('text/csv; charset=utf-8')
      expect(response.headers.get('content-disposition')).toBe('attachment; filename="redeem-codes-batch1.csv"')
      const bytes = new Uint8Array(await response.arrayBuffer())
      expect(Array.from(bytes.slice(0, 3))).toEqual([239, 187, 191])
      const text = new TextDecoder().decode(bytes.slice(3))
      expect(text).toBe(header+'\r\n'+['ABCD-EFGH-JKLM', 'OTHER1'].map(code => `${code},batch1,10,3,0,,,"'=SUM(1,2)\n""quoted""",,2022`).join('\r\n')+'\r\n')
      const head = await h.request('/redeem-codes.csv?batch=batch1', 'admin', 'HEAD')
      expect(head.status).toBe(200); expect(await head.text()).toBe('')
      expect(head.headers.get('content-type')).toBe('text/csv; charset=utf-8')
    } finally { await h.close() }
  })
  it('空批次CSV仍BOM+表头+CRLF，默认文件名all和空列表保持', async () => {
    const h = await setup(backend)
    try {
      const response = await h.request('/redeem-codes.csv?batch=absent')
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(new TextEncoder().encode('\uFEFF'+header+'\r\n'))
      expect((await h.request('/redeem-codes.csv')).headers.get('content-disposition')).toBe('attachment; filename="redeem-codes-all.csv"')
      expect(await (await h.request('/redeem-codes?batch=absent')).json()).toEqual({ codes: [] })
    } finally { await h.close() }
  })
  it('真实10001码CSV最多10000行，不接受浏览器扩展limit', async () => {
    const h = await setup(backend)
    try {
      for (let i = 0; i < 11; i++) await h.store.createBatch({ adminUserId: 'admin', auditId: `large${i}`, now: '2099', batchId: 'large', codes: Array.from({ length: Math.min(1000, 10001 - i * 1000) }, (_, j) => `CODE${String(i * 1000 + j).padStart(5, '0')}`), credits: 1, maxUses: 1, creditValidDays: null, expiresAt: null, note: 'large' })
      const response = await h.request('/redeem-codes.csv?batch=large&limit=20000')
      const text = new TextDecoder().decode(await response.arrayBuffer())
      expect(text.split('\r\n')).toHaveLength(10002)
      expect(text).toContain('CODE09999,large'); expect(text).not.toContain('CODE10000,large')
    } finally { await h.close() }
  })
  it('query-only合法POST404且数据审计零变化', async () => {
    const h = await setup(backend)
    try {
      const before = await h.database.query('SELECT * FROM redeem_codes ORDER BY code')
      const audit = await h.database.query('SELECT * FROM admin_audit ORDER BY id')
      for (const path of ['/redeem-codes', '/redeem-codes/OTHER1/disable']) expect((await h.request(path, 'admin', 'POST')).status).toBe(404)
      expect(h.calls()).toBe(0)
      expect(await h.database.query('SELECT * FROM redeem_codes ORDER BY code')).toEqual(before)
      expect(await h.database.query('SELECT * FROM admin_audit ORDER BY id')).toEqual(audit)
    } finally { await h.close() }
  })
  it('完整native管理factory组合读写，PG不提供DB也能完成停用并读取事实', async () => {
    const h = await setup(backend, false, true)
    try {
      expect((await h.request('/redeem-codes/OTHER1/disable', 'admin', 'POST')).status).toBe(200)
      const response = await h.request()
      expect(response.status).toBe(200)
      const data = await response.json() as { codes: Array<{ code: string; disabled_at: string | null }> }
      expect(data.codes.find(row => row.code === 'OTHER1')!.disabled_at).toEqual(expect.any(String))
      expect(await h.database.query("SELECT target_id FROM admin_audit WHERE action='redeem.disable'")).toEqual([{ target_id: 'OTHER1' }])
    } finally { await h.close() }
  })
  for (const path of ['/redeem-codes', '/redeem-codes.csv']) it(`${path}真实故障500原对象stack不返回空导出`, async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE redeem_codes RENAME TO unavailable_table')
      expect((await h.request(path)).status).toBe(500)
      expect(h.error().caught).toBeInstanceOf(Error); expect(h.error().caught).toBe(h.error().original)
      expect((h.error().caught as Error).stack).toBe(h.error().stack); expect(h.error().stack).toBeTruthy()
    } finally { await h.close() }
  })
})
it('默认Workers组合原生D1列表CSV，写工厂继续可用', async () => {
  const h = await setup('d1', true)
  try {
    expect(await (await h.request()).json()).toMatchObject({ codes: [{ display: 'ABCD-EFGH-JKLM' }, { code: 'OTHER1' }, { code: 'PROMO2026' }] })
    expect((await h.request('/redeem-codes.csv')).headers.get('content-type')).toBe('text/csv; charset=utf-8')
    expect((await h.request('/redeem-codes/OTHER1/disable', 'admin', 'POST')).status).toBe(200)
  } finally { await h.close() }
})
