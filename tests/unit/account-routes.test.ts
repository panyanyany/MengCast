import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { app } from '#/server/app'
import { ledgerStatements } from '#/server/credits'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

const ORIGIN = 'http://localhost'

describe('账户 HTTP 导出与注销保持隔离', () => {
  let sqlite: DatabaseSync
  let env: Env
  let cookie: string
  let userId: string
  const objects = new Set<string>()
  // 使用真实会话和数据库；仅对象存储使用隔离边界，避免删除实际媒体。
  const request = (path: string, method = 'GET', origin = ORIGIN, auth = cookie) => app.request(`${ORIGIN}${path}`, {
    method, headers: { cookie: auth, origin },
  }, env)
  const login = async (email: string) => {
    const response = await app.request(`${ORIGIN}/api/auth/dev-login`, { method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ email }) }, env)
    expect(response.status).toBe(200)
    return response.headers.get('set-cookie')!.split(';')[0]!
  }
  beforeEach(async () => {
    sqlite = new DatabaseSync(':memory:')
    migrate(sqlite)
    objects.clear()
    // 显式提供允许的限流边界；配置缺失仍由真实运行时拒绝。
    env = { DB: d1Shim(sqlite), KV: kvShim(), APP_ENV: 'development', SITE_URL: ORIGIN,
      AUTH_LIMITER: { limit: async () => ({ success: true }) },
      ADMIN_EMAILS: '', SESSION_SECRET: 'test-session-secret-0123456789abcdef', MEDIA: {
        list: async ({ prefix, cursor }: { prefix: string; cursor?: string }) => {
          const keys = [...objects].filter((key) => key.startsWith(prefix))
          return { objects: keys.slice(0, 1).map((key) => ({ key })), truncated: keys.length > 1, cursor: cursor ?? 'next' }
        },
        delete: async (keys: string[]) => { keys.forEach((key) => objects.delete(key)) },
      } } as unknown as Env
    cookie = await login('owner@example.com')
    userId = (sqlite.prepare('SELECT id FROM users WHERE email = ?').get('owner@example.com') as { id: string }).id
    await login('other@example.com')
    for (const row of sqlite.prepare('SELECT id FROM users').all()) {
      const id = String(row.id)
      sqlite.prepare("INSERT INTO uploads (id,user_id,r2_key,content_type,size_bytes,created_at) VALUES (?,?,?,'image/png',1,?)")
        .run(`upload-${id}`, id, `uploads/${id}/photo`, new Date().toISOString())
      sqlite.prepare(`INSERT INTO generations (id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,provider,created_at,updated_at)
        VALUES (?,?,'template','short',5,1,?,'mock',?,?)`).run(`gen-${id}`, id, `upload-${id}`, new Date().toISOString(), new Date().toISOString())
      objects.add(`uploads/${id}/photo`)
      objects.add(`uploads/${id}/second`)
      objects.add(`outputs/${id}/video`)
    }
    await env.DB.batch(ledgerStatements(env.DB, { userId, delta: 17, reason: 'admin_adjust', idempotencyKey: 'account-test' }))
  })
  afterEach(() => sqlite.close())

  it('导出只含本人数据，并保留下载与禁缓存响应头', async () => {
    const response = await request('/api/account/export')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-disposition')).toMatch(/^attachment; filename=".*\.json"$/)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    const data = await response.json() as { account: { id: string }; uploads: { id: string }[]; generations: { id: string }[] }
    expect(data.account.id).toBe(userId)
    expect(data.uploads.map((row) => row.id)).toEqual([`upload-${userId}`])
    expect(data.generations.map((row) => row.id)).toEqual([`gen-${userId}`])
    expect(JSON.stringify(data)).not.toContain('other@example.com')
    expect(JSON.stringify(data)).not.toContain('r2_key')
  })

  it('注销匿名化、清理本人全部分页媒体、回收余额并撤销所有会话', async () => {
    const secondCookie = await login('owner@example.com')
    const response = await request('/api/account', 'DELETE')
    expect(await response.json()).toEqual({ ok: true })
    expect(response.headers.get('set-cookie')).toContain('sid=;')
    expect(sqlite.prepare('SELECT email,name,avatar_url,google_sub,status,credits FROM users WHERE id = ?').get(userId))
      .toEqual({ email: `deleted+${userId}@deleted.invalid`, name: null, avatar_url: null, google_sub: null, status: 'deleted', credits: 0 })
    for (const table of ['uploads', 'generations', 'sessions']) {
      expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`).get(userId)).toEqual({ n: 0 })
      expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id != ?`).get(userId)).toEqual({ n: 1 })
    }
    expect([...objects].some((key) => key.includes(userId))).toBe(false)
    expect(objects.size).toBe(3)
    expect(sqlite.prepare('SELECT SUM(delta) AS balance FROM credit_ledger WHERE user_id = ?').get(userId)).toEqual({ balance: 0 })
    expect(sqlite.prepare('SELECT SUM(remaining) AS balance FROM credit_grants WHERE user_id = ?').get(userId)).toEqual({ balance: 0 })
    expect(sqlite.prepare("SELECT idempotency_key FROM credit_ledger WHERE reason = 'account_deleted'").get())
      .toEqual({ idempotency_key: `account_deleted:${userId}` })
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM deleted_accounts').get()).toEqual({ n: 1 })
    expect((await request('/api/account/export', 'GET', ORIGIN, secondCookie)).status).toBe(401)
  })

  it('会话撤销尾部失败时，账户及财务和所有会话必须回滚', async () => {
    await login('owner@example.com')
    const before = sqlite.prepare('SELECT * FROM users WHERE id=?').get(userId)
    sqlite.exec("CREATE TRIGGER reject_account_sessions BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT,'account_session_failure'); END")
    const response = await request('/api/account', 'DELETE')
    expect(response.status).toBe(500)
    expect(sqlite.prepare('SELECT * FROM users WHERE id=?').get(userId)).toEqual(before)
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id=?').get(userId)).toEqual({ n: 2 })
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM credit_ledger WHERE reason='account_deleted'").get()).toEqual({ n: 0 })
  })

  it('仍会续费的有效订阅拒绝注销，取消续费后允许', async () => {
    const now = new Date().toISOString()
    sqlite.prepare(`INSERT INTO subscriptions (id,user_id,provider,provider_subscription_id,plan_id,interval,credits_per_month,amount_cents,currency,status,current_period_end,created_at,updated_at)
      VALUES ('sub',?,'mock','provider-sub','plan','month',10,100,'USD','active',?,?,?)`)
      .run(userId, new Date(Date.now() + 86400000).toISOString(), now, now)
    const before = [...objects]
    const response = await request('/api/account', 'DELETE')
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: 'subscription_active' })
    expect([...objects]).toEqual(before)
    expect((await request('/api/account/export')).status).toBe(200)
    sqlite.exec("UPDATE subscriptions SET cancel_at_period_end = 1")
    expect((await request('/api/account', 'DELETE')).status).toBe(200)
  })

  it('保留鉴权、公共 CSRF 和导出限流边界', async () => {
    expect((await request('/api/account/export', 'GET', ORIGIN, '')).status).toBe(401)
    expect((await request('/api/account', 'DELETE', ORIGIN, '')).status).toBe(401)
    expect((await request('/api/account', 'DELETE', 'https://other.example')).status).toBe(403)
    env.AUTH_LIMITER = { limit: async () => ({ success: false }) } as Env['AUTH_LIMITER']
    expect((await request('/api/account/export')).status).toBe(429)
    expect(sqlite.prepare('SELECT status FROM users WHERE id = ?').get(userId)).toEqual({ status: 'active' })
  })
})
