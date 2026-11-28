import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { createAdminRedeemWriteRoutes } from '../../src/server/redeem'
import { registerRedeemAdminRoutes } from '../../src/server/platform/workers-redeem'
import { describe, expect, it, vi } from 'vitest'
import type { AdminRedeemCreateCommand } from '../../src/server/admin-redeem-store'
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
async function setup(backend: BusinessBackend, defaults = false) {
  const h = await createBusinessHarness(backend)
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  await h.database.execute("INSERT INTO users(id,email,role,created_at) VALUES ('admin','admin@example.com','admin','2020'),('member','member@example.com','user','2020')")
  for (const userId of ['admin', 'member']) await sessions.create({ id: await sha256Hex(userId), userId, expiresAt: '2099', createdAt: '2026', userAgent: null, ip: null })
  const store = h.d1 ? createD1AdminRedeemStore(h.d1) : createPostgresAdminRedeemStore(h.pool!)
  let caught: unknown, original: unknown, stack: string | undefined, calls = 0
  const commands: AdminRedeemCreateCommand[] = []
  const capture = (error: unknown) => { original = error; stack = error instanceof Error ? error.stack : undefined }
  const observed = {
    async createBatch(c: AdminRedeemCreateCommand) {
      calls++; commands.push(c)
      try { const result = await store.createBatch(c); if (result !== 'created') capture(result.cause); return result } catch (error) { capture(error); throw error }
    },
    async disable(c: Parameters<typeof store.disable>[0]) { calls++; try { await store.disable(c) } catch (error) { capture(error); throw error } },
  }
  const host = new Hono<AppContext>()
  host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' }, (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  host.use('*', async (c, next) => {
    c.set('authentication', { sessions, signup, adminEmails: [], readLoginSettings: async () => ({ signupBonusCredits: 0, signupBonusValidDays: 0, referralRewardCredits: 0 }) })
    if (c.req.method === 'POST' && c.req.header('origin') !== origin) throw new ApiError(403, 'bad_origin')
    c.set('user', await loadSessionUser(c)); await next()
  })
  const routes = new Hono<AppContext>()
  if (defaults) registerRedeemAdminRoutes(routes)
  else routes.route('/', createAdminRedeemWriteRoutes<AppContext>({ store: observed }))
  host.route('/admin', routes)
  const request = (path = '/redeem-codes', body: unknown = { credits: 10, note: '活动', code: 'CODE1' }, user = 'admin', requestOrigin = origin) => host.request(`${origin}/admin${path}`, {
    method: 'POST', headers: { cookie: user ? `sid=${user}` : '', origin: requestOrigin, 'content-type': 'application/json' }, body: JSON.stringify(body),
  }, (defaults ? { APP_ENV: 'development', DB: h.d1 } : {}) as unknown as Env)
  return { ...h, store, request, commands, calls: () => calls, error: () => ({ caught, original, stack }) }
}
/** 旧默认HTTP真实分写缺陷：审计CHECK失败必须撤销创建或首次停用。 */
for (const action of ['create', 'disable'] as const) it(`旧默认D1 ${action}尾audit CHECK应整笔回滚`, async () => {
  const h = await setup('d1', true)
  try {
    if (action === 'disable') expect((await h.request()).status).toBe(201)
    const before = await h.database.query('SELECT * FROM redeem_codes ORDER BY code')
    await h.database.execute('CREATE TABLE http_redeem_guard(ok INTEGER CONSTRAINT http_redeem_check CHECK(ok=1))')
    await h.database.execute('CREATE TRIGGER http_redeem_tail BEFORE INSERT ON admin_audit BEGIN INSERT INTO http_redeem_guard VALUES(0); END')
    expect((await h.request(action === 'create' ? '/redeem-codes' : '/redeem-codes/CODE1/disable')).status).toBe(500)
    expect(await h.database.query('SELECT * FROM redeem_codes ORDER BY code')).toEqual(before)
  } finally { await h.close() }
})
const body = { credits: 10, note: ' 活动 ', code: 'custom1' }
/** 全表快照验证拒绝及尾部异常没有部分写入。 */
async function snapshot(h: Awaited<ReturnType<typeof setup>>) {
  return Promise.all(['redeem_codes', 'admin_audit'].map(table => h.database.query(`SELECT * FROM ${table} ORDER BY 1`)))
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}兑换码后台写HTTP`, () => {
  it('两POST权限/CSRF与全部输入校验拒绝先于原生写入', async () => {
    const h = await setup(backend)
    try {
      for (const path of ['/redeem-codes', '/redeem-codes/CODE1/disable']) {
        expect((await h.request(path, body, '')).status).toBe(401)
        expect((await h.request(path, body, 'member')).status).toBe(403)
        expect((await h.request(path, body, 'admin', 'https://other.example')).status).toBe(403)
      }
      const invalid: Array<[Record<string, unknown>, string]> = [
        [{ credits: 0 }, 'invalid_credits'], [{ credits: 100001 }, 'invalid_credits'], [{ count: 0 }, 'invalid_count'], [{ count: 1001 }, 'invalid_count'],
        [{ maxUses: 0 }, 'invalid_max_uses'], [{ maxUses: 100001 }, 'invalid_max_uses'], [{ creditValidDays: 0 }, 'invalid_expiry'], [{ expiresInDays: 3651 }, 'invalid_expiry'],
        [{ note: '' }, 'note_required'], [{ note: 'x'.repeat(201) }, 'note_required'], [{ code: 'bad_' }, 'invalid_code'], [{ count: 2 }, 'invalid_count'],
      ]
      for (const [patch, error] of invalid) { const response = await h.request(undefined, { ...body, ...patch }); expect(response.status).toBe(400); expect(await response.json()).toEqual({ error }) }
      expect((await h.request('/redeem-codes/bad_/disable')).status).toBe(404)
      expect(h.calls()).toBe(0); expect(await snapshot(h)).toEqual([[], []])
    } finally { await h.close() }
  })
  it('可信字段/expiry/展示响应与同事务审计，custom重复409，首次/重复停用及missing保持', async () => {
    const h = await setup(backend)
    try {
      const response = await h.request(undefined, { ...body, creditValidDays: 30, expiresInDays: 2, adminUserId: 'forged', auditId: 'forged', now: 'forged' })
      expect(response.status).toBe(201)
      const result = await response.json() as { batchId: string; codes: string[] }
      expect(result.codes).toEqual(['CUSTOM1']); expect(result.batchId).toMatch(/^rdb_/)
      const row = await h.database.first<{ created_at: string; expires_at: string; created_by: string; note: string }>('SELECT * FROM redeem_codes')
      expect(row).toMatchObject({ created_by: 'admin', note: '活动' })
      expect(Date.parse(row!.expires_at) - Date.parse(row!.created_at)).toBe(2 * 86400_000)
      const audit = await h.database.first<{ id: string; detail: string }>('SELECT * FROM admin_audit')
      expect(audit!.id).toMatch(/^aud_/); expect(JSON.parse(audit!.detail)).toMatchObject({ count: 1, creditValidDays: 30, expiresAt: row!.expires_at })
      const duplicate = await h.request(undefined, body)
      expect(duplicate.status).toBe(409); expect(await duplicate.json()).toEqual({ error: 'code_exists' })
      expect((await h.request('/redeem-codes/custom-1/disable')).status).toBe(200)
      const before = await snapshot(h)
      expect((await h.request('/redeem-codes/CUSTOM1/disable')).status).toBe(200)
      expect((await h.request('/redeem-codes/MISSING/disable')).status).toBe(404)
      expect(await snapshot(h)).toEqual(before)
    } finally { await h.close() }
  })
  for (const mode of ['dedupe', 'retry', 'exhaust'] as const) it(`真实数据库随机边界${mode}保实际count/固定标识/有限重试原cause`, async () => {
    const h = await setup(backend)
    let random: ReturnType<typeof vi.spyOn> | undefined
    try {
      if (mode !== 'dedupe') await h.store.createBatch({ adminUserId: 'admin', auditId: 'old', now: '2020', batchId: 'old', codes: ['AAAAAAAAAAAA'], credits: 1, maxUses: 1, creditValidDays: null, expiresAt: null, note: 'old' })
      const real = crypto.getRandomValues.bind(crypto)
      let calls = 0
      random = vi.spyOn(crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView<ArrayBuffer>>(array: T): T => {
        calls++
        if (calls <= 2) { real(array); return array }
        if (array instanceof Uint8Array) array.fill(mode === 'dedupe' || (mode === 'retry' && calls > 3) ? 1 : 0)
        return array
      })
      const response = await h.request(undefined, { credits: 10, note: 'random', count: mode === 'dedupe' ? 3 : 1 })
      expect(response.status).toBe(mode === 'exhaust' ? 500 : 201)
      expect(h.commands).toHaveLength(mode === 'dedupe' ? 1 : mode === 'retry' ? 2 : 3)
      expect(new Set(h.commands.map(c => `${c.auditId}|${c.batchId}|${c.now}`)).size).toBe(1)
      if (mode === 'exhaust') {
        expect(h.error().caught).toBeInstanceOf(Error)
        expect(h.error().caught).toBe(h.error().original); expect((h.error().caught as Error).stack).toBe(h.error().stack)
        expect((await h.database.query('SELECT code FROM redeem_codes'))).toEqual([{ code: 'AAAAAAAAAAAA' }])
        expect((await h.database.query('SELECT id FROM admin_audit'))).toEqual([{ id: 'old' }])
      } else {
        expect(await response.json()).toMatchObject({ codes: ['BBBB-BBBB-BBBB'] })
        expect(await h.database.first("SELECT credits FROM redeem_codes WHERE code='BBBBBBBBBBBB'")).toEqual({ credits: 10 })
        const audits = await h.database.query<{ detail: string }>("SELECT detail FROM admin_audit WHERE action='redeem.create' AND id<>'old'")
        expect(audits).toHaveLength(1); expect(JSON.parse(audits[0]!.detail).count).toBe(1)
      }
    } finally { random?.mockRestore(); await h.close() }
  })
  for (const action of ['create', 'disable'] as const) for (const kind of ['check', 'unique'] as const) it(`${action}真实尾audit ${kind}500原错且不重试全退`, async () => {
    const h = await setup(backend)
    try {
      if (action === 'disable') expect((await h.request(undefined, body)).status).toBe(201)
      if (kind === 'unique') {
        await h.database.execute('CREATE UNIQUE INDEX http_redeem_unique ON admin_audit(target_id)')
        await h.database.execute("INSERT INTO admin_audit VALUES('old','other','old','old','CUSTOM1',NULL,'2020')")
        // 创建时约束选动作固定值，确保未知唯一来自audit而非code。
        if (action === 'create') {
          await h.database.execute('DROP INDEX http_redeem_unique')
          await h.database.execute('CREATE UNIQUE INDEX http_redeem_unique ON admin_audit(action)')
          await h.database.execute("INSERT INTO admin_audit VALUES('create-old','other','redeem.create','old','other',NULL,'2020')")
        }
      } else {
        await h.database.execute('CREATE TABLE http_redeem_guard(ok INTEGER CONSTRAINT http_redeem_check CHECK(ok=1))')
        if (h.d1) await h.database.execute('CREATE TRIGGER http_redeem_tail BEFORE INSERT ON admin_audit BEGIN INSERT INTO http_redeem_guard VALUES(0); END')
        else {
          await h.database.execute('CREATE FUNCTION http_redeem_tail_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO http_redeem_guard VALUES(0); RETURN NEW; END $$')
          await h.database.execute('CREATE TRIGGER http_redeem_tail BEFORE INSERT ON admin_audit FOR EACH ROW EXECUTE FUNCTION http_redeem_tail_fn()')
        }
      }
      const before = await snapshot(h), calls = h.calls()
      expect((await h.request(action === 'create' ? '/redeem-codes' : '/redeem-codes/CUSTOM1/disable', action === 'create' ? { credits: 10, note: 'random' } : {})).status).toBe(500)
      expect(h.calls() - calls).toBe(1); expect(h.error().caught).toBeInstanceOf(Error); expect(h.error().caught).toBe(h.error().original)
      expect((h.error().caught as Error).stack).toBe(h.error().stack); expect(h.error().stack).toBeTruthy()
      expect(await snapshot(h)).toEqual(before)
    } finally { await h.close() }
  })
})
