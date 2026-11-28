import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { app } from '#/server/app'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

const ORIGIN = 'http://localhost'
describe('后台用户 HTTP 权限与账务', () => {
  let sqlite: DatabaseSync
  let env: Env
  let admin: string
  let member: string
  let userId: string
  // 使用真实登录、公共中间件和 SQLite 账务，不替换内部业务函数。
  const request = (path: string, cookie = admin, body?: unknown) => app.request(`${ORIGIN}/api${path}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, env)
  const login = async (email: string) => (await request('/auth/dev-login', '', { email })).headers.get('set-cookie')!.split(';')[0]!
  beforeEach(async () => {
    sqlite = new DatabaseSync(':memory:'); migrate(sqlite)
    env = { DB: d1Shim(sqlite), KV: kvShim(), APP_ENV: 'development', SITE_URL: ORIGIN,
      ADMIN_EMAILS: 'admin@example.com', SESSION_SECRET: 'test-session-secret-0123456789abcdef' } as unknown as Env
    admin = await login('admin@example.com'); member = await login('member@example.com')
    userId = (sqlite.prepare('SELECT id FROM users WHERE email = ?').get('member@example.com') as { id: string }).id
  })
  afterEach(() => { sqlite.close(); vi.restoreAllMocks() })

  it('匿名和普通用户不能查询或修改后台用户', async () => {
    for (const cookie of ['', member]) {
      for (const [path, body] of [['/admin/users', undefined], [`/admin/users/${userId}`, undefined],
        [`/admin/users/${userId}/credits`, { delta: 10, note: '补偿' }], [`/admin/users/${userId}/status`, { status: 'banned' }]] as const) {
        expect((await request(path, cookie, body)).status).toBe(cookie ? 403 : 401)
      }
    }
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM admin_audit').get()).toEqual({ n: 0 })
  })

  it('管理员筛选用户、调整积分并查询三方账务和审计', async () => {
    const users = await (await request('/admin/users?q=member&role=user&status=active&sort=credits')).json() as { users: { id: string }[] }
    expect(users.users.map((u) => u.id)).toEqual([userId])
    for (const body of [{ delta: 0, note: '无效' }, { delta: 1, note: '' }, { delta: -1, note: '无效', expiresInDays: 1 }]) {
      expect((await request(`/admin/users/${userId}/credits`, admin, body)).status).toBe(400)
    }
    expect((await request(`/admin/users/${userId}/credits`, admin, { delta: 25, note: '补偿', expiresInDays: 7 })).status).toBe(200)
    expect((await request(`/admin/users/${userId}/credits`, admin, { delta: -5, note: '更正' })).status).toBe(200)
    const detail = await (await request(`/admin/users/${userId}`)).json() as {
      user: { credits: number }; ledger: { delta: number }[]; grants: { remaining: number; expires_at: string }[]; audit: { action: string }[]
    }
    expect(detail.user.credits).toBe(20)
    expect(detail.ledger.reduce((sum, row) => sum + row.delta, 0)).toBe(20)
    expect(detail.grants.reduce((sum, row) => sum + row.remaining, 0)).toBe(20)
    expect(detail.grants[0]!.expires_at).toBeTruthy()
    expect(detail.audit.map((row) => row.action)).toEqual(['credits.adjust', 'credits.adjust'])
    const insufficient = await request(`/admin/users/${userId}/credits`, admin, { delta: -21, note: '超额扣减' })
    expect(insufficient.status).toBe(400)
    expect(await insufficient.json()).toMatchObject({ error: 'insufficient_credits', message: '扣减后余额会小于 0' })
    expect(sqlite.prepare('SELECT credits FROM users WHERE id = ?').get(userId)).toEqual({ credits: 20 })
    expect(sqlite.prepare('SELECT SUM(delta) AS n FROM credit_ledger WHERE user_id = ?').get(userId)).toEqual({ n: 20 })
    expect(sqlite.prepare('SELECT SUM(remaining) AS n FROM credit_grants WHERE user_id = ?').get(userId)).toEqual({ n: 20 })
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM admin_audit').get()).toEqual({ n: 2 })
    expect((await request('/admin/users/missing')).status).toBe(404)
  })

  it('审计尾部约束失败返回500并回滚整笔HTTP调整', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    sqlite.exec(`CREATE TRIGGER audit_tail BEFORE INSERT ON admin_audit
      BEGIN SELECT RAISE(ABORT,'CHECK constraint failed: unknown_audit_guard'); END`)
    const response = await request(`/admin/users/${userId}/credits`, admin, { delta: 25, note: '补偿' })
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'internal_error' })
    expect(sqlite.prepare('SELECT credits FROM users WHERE id=?').get(userId)).toEqual({ credits: 0 })
    expect(sqlite.prepare('SELECT id FROM credit_ledger WHERE user_id=?').all(userId)).toEqual([])
    expect(sqlite.prepare('SELECT id FROM credit_grants WHERE user_id=?').all(userId)).toEqual([])
    expect(sqlite.prepare('SELECT id FROM admin_audit').all()).toEqual([])
    expect(log.mock.calls[0]?.[0]).toBeInstanceOf(Error)
  })

  it('未知账务CHECK返回500，不误报余额不足；独立请求各用新操作键', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    for (let i = 0; i < 2; i++) expect((await request(`/admin/users/${userId}/credits`, admin, { delta: 3, note: '补偿' })).status).toBe(200)
    const keys = sqlite.prepare("SELECT idempotency_key FROM credit_ledger WHERE user_id=?").all(userId)
    expect(keys).toHaveLength(2)
    expect(keys[0]).not.toEqual(keys[1])
    sqlite.exec(`CREATE TRIGGER grant_fault BEFORE INSERT ON credit_grants
      BEGIN SELECT RAISE(ABORT,'CHECK constraint failed: unknown_grant_guard'); END`)
    const response = await request(`/admin/users/${userId}/credits`, admin, { delta: 5, note: '补偿' })
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'internal_error' })
    expect(sqlite.prepare('SELECT credits FROM users WHERE id=?').get(userId)).toEqual({ credits: 6 })
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM admin_audit').get()).toEqual({ n: 2 })
  })

  it('封禁撤销会话且保留审计，不能修改自己或写非法状态', async () => {
    expect((await request(`/admin/users/${userId}/status`, admin, { status: 'invalid' })).status).toBe(400)
    const ownId = (sqlite.prepare('SELECT id FROM users WHERE email = ?').get('admin@example.com') as { id: string }).id
    expect((await request(`/admin/users/${ownId}/status`, admin, { status: 'banned' })).status).toBe(400)
    expect((await request(`/admin/users/${userId}/status`, admin, { status: 'banned' })).status).toBe(200)
    expect(sqlite.prepare('SELECT status FROM users WHERE id = ?').get(userId)).toEqual({ status: 'banned' })
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(userId)).toEqual({ n: 0 })
    expect(await (await request('/me', member)).json()).toMatchObject({ user: null })
    expect(sqlite.prepare('SELECT action, target_id FROM admin_audit').all()).toEqual([{ action: 'user.ban', target_id: userId }])
  })
})
