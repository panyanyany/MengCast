import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { describe, expect, it } from 'vitest'
import { createAccountExportRoutes } from '../../src/server/routes/account'
import { accountRoutes } from '../../src/server/platform/workers-account-routes'
import { exportFileName } from '../../src/server/account-export'
import { createD1AccountExportStore, createPostgresAccountExportStore } from '../../src/server/platform/database/account-export-store'
import { createD1CreditTransactions } from '../../src/server/platform/database/d1-transactions'
import { createPostgresCreditTransactions } from '../../src/server/platform/database/postgres-transactions'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const origin = 'http://localhost'
const sections = ['account', 'sessions', 'orders', 'subscriptions', 'creditLedger', 'creditGrants', 'referredBy', 'referralsSent', 'uploads', 'generations', 'contactMessages', 'takedownRequests', 'emails']
/** 两个真实会话和各13分区，财务夹具通过原生事务保持三账一致。 */
async function setup(backend: BusinessBackend, defaults = false) {
  const h = await createBusinessHarness(backend)
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  const transactions = h.d1 ? createD1CreditTransactions(h.d1) : createPostgresCreditTransactions(h.pool!)
  for (const id of ['owner', 'other']) {
    await h.seed({ userId: id, orderId: `${id}-order`, generationId: `${id}-generation` })
    await sessions.create({ id: await sha256Hex(id), userId: id, expiresAt: '2099', createdAt: '2026', userAgent: 'own-agent', ip: 'own-ip' })
    // 固定设施身份不接受请求输入；数据库读取仍由真正原生store执行。
    await h.database.execute(`UPDATE users SET google_sub='secret-sub-${id}',attribution='{"source":"search"}' WHERE id='${id}'`)
    await h.database.execute(`UPDATE orders SET attribution='broken-json',provider_payment_id='secret-payment' WHERE user_id='${id}'`)
    await h.database.execute(`INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,credits_per_month,amount_cents,currency,status,created_at,updated_at) VALUES ('sub-${id}','${id}','mock','secret-remote-${id}','plan','year',10,100,'USD','active','2026','2026')`)
    await transactions.execute({ accountIds: [id], steps: [{ kind: 'ledger', entry: { userId: id, delta: 5, reason: 'admin_adjust', idempotencyKey: `secret-key-${id}`, note: 'public note' } }] })
    await h.database.execute(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at) VALUES ('upload-${id}','${id}','secret-r2-${id}','image/png',1,'2026')`)
    await h.database.execute(`UPDATE generations SET upload_id='upload-${id}',provider_request_id='secret-request',provider_meta='secret-meta',error_message='secret-error' WHERE user_id='${id}'`)
    await h.database.execute(`INSERT INTO contact_messages(id,user_id,email,topic,message,created_at) VALUES ('contact-${id}','${id}','${id}@example.com','help','hello','2026')`)
    await h.database.execute(`INSERT INTO takedown_requests(id,reporter_name,reporter_email,reporter_user_id,content_ref,reason,due_at,created_at) VALUES ('take-${id}','Name','${id}@example.com','${id}','video','copyright','2026-01-03','2026')`)
    await h.database.execute(`INSERT INTO email_outbox(id,user_id,to_email,dedupe_key,template,next_attempt_at,created_at) VALUES ('email-${id}','${id}','${id}@example.com','secret-dedupe-${id}','test','2026','2026')`)
  }
  await h.database.execute("INSERT INTO referrals(invitee_id,inviter_id,ip_hash,status,created_at) VALUES ('owner','other','secret-ip','pending','2026'),('other','owner','secret-ip','pending','2026')")
  const native = h.d1 ? createD1AccountExportStore(h.d1) : createPostgresAccountExportStore(h.pool!)
  let caught: unknown, original: unknown, stack: string | undefined, snapshots = 0, denied = false, limitError: Error | undefined
  const keys: string[] = []
  const limit = async (key: string) => { keys.push(key); if (limitError) throw limitError; if (denied) throw new ApiError(429, 'rate_limited') }
  const store = { async snapshot(userId: string) {
    snapshots++
    try { return await native.snapshot(userId) } catch (error) { original = error; stack = error instanceof Error ? error.stack : undefined; throw error }
  } }
  const host = new Hono<AppContext>()
  host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' }, (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  host.use('*', async (c, next) => {
    c.set('authentication', { sessions, signup, adminEmails: [], readLoginSettings: async () => ({ signupBonusCredits: 0, signupBonusValidDays: 0, referralRewardCredits: 0 }) })
    if (!['GET', 'HEAD'].includes(c.req.method) && c.req.header('origin') !== origin) throw new ApiError(403, 'bad_origin')
    c.set('user', await loadSessionUser(c)); await next()
  })
  host.route('/', defaults ? accountRoutes : createAccountExportRoutes<AppContext>({ store, limit }))
  const env = defaults ? { APP_ENV: 'development', DB: h.d1, AUTH_LIMITER: { async limit({ key }: { key: string }) { keys.push(key); return { success: !denied } } } } : {}
  const request = (path = '/api/account/export', user = 'owner', method = 'GET') => host.request(origin+path, { method, headers: { cookie: user ? `sid=${user}` : '', origin } }, env as unknown as Env)
  return { ...h, request, keys, snapshots: () => snapshots, error: () => ({ caught, original, stack }), deny: () => { denied = true }, failLimit: (error: Error) => { limitError = error } }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}本人数据导出HTTP`, () => {
  it('匿名GET/HEAD先401，不调用限流/坏表快照；撤销会话下次立即生效', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE email_outbox RENAME TO unavailable_table')
      for (const method of ['GET', 'HEAD']) expect((await h.request(undefined, '', method)).status).toBe(401)
      await h.database.execute("DELETE FROM sessions WHERE user_id='owner'")
      expect((await h.request()).status).toBe(401); expect(h.keys).toEqual([]); expect(h.snapshots()).toBe(0)
    } finally { await h.close() }
  })
  it('完整13区段仅本人、隐藏内部敏感字段，展开JSON及附件/private no-store头', async () => {
    const h = await setup(backend)
    try {
      const response = await h.request('/api/account/export?userId=other')
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('application/json')
      expect(response.headers.get('content-disposition')).toBe(`attachment; filename="${exportFileName()}"`)
      expect(response.headers.get('cache-control')).toBe('private, no-store')
      const data = await response.json() as Record<string, unknown>
      expect(Object.keys(data).sort()).toEqual([...sections, 'exportedAt', 'site'].sort())
      expect(data.account).toMatchObject({ id: 'owner', email: 'owner@example.com', credits: 5, attribution: { source: 'search' } })
      for (const key of sections.filter(key => key !== 'account')) expect(data[key]).toHaveLength(1)
      expect(data.orders).toMatchObject([{ id: 'owner-order', attribution: 'broken-json' }])
      expect(data.site).toMatchObject({ name: expect.any(String), url: expect.any(String), contact: expect.any(String) })
      expect(Number.isNaN(Date.parse(String(data.exportedAt)))).toBe(false)
      expect(JSON.stringify(data)).not.toMatch(/secret-|other@example|other-order|other-generation|other-user|google_sub|provider_request_id|r2_key|idempotency/)
      expect(h.keys).toEqual(['export:owner']); expect(h.snapshots()).toBe(1)
      const balance = await h.read({ userId: 'owner', orderId: 'owner-order', generationId: 'owner-generation' })
      expect(balance.balance).toBe(5); expect(balance.balance).toBe(balance.ledger); expect(balance.balance).toBe(balance.grants)
    } finally { await h.close() }
  })
  it('会话切换只导出新账号，GET/HEAD均逐请求限流，HEAD附件无响应体', async () => {
    const h = await setup(backend)
    try {
      const response = await h.request(undefined, 'other')
      expect(response.status).toBe(200)
      const data = await response.json() as Record<string, unknown>
      expect(data.account).toMatchObject({ id: 'other' }); expect(JSON.stringify(data)).not.toContain('owner@example.com')
      const head = await h.request(undefined, 'other', 'HEAD')
      expect(head.status).toBe(200); expect(await head.text()).toBe('')
      expect(head.headers.get('content-disposition')).toContain('attachment; filename='); expect(head.headers.get('cache-control')).toBe('private, no-store')
      expect(h.keys).toEqual(['export:other', 'export:other'])
    } finally { await h.close() }
  })
  it('显式限流拒绝429且先于坏表读取，未知限流错误保持原对象500', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE email_outbox RENAME TO unavailable_table')
      h.deny(); expect((await h.request()).status).toBe(429)
      expect(h.snapshots()).toBe(0)
      const error = new Error('rate dependency unavailable'); h.failLimit(error)
      expect((await h.request()).status).toBe(500); expect(h.error().caught).toBe(error); expect((h.error().caught as Error).stack).toBe(error.stack)
      expect(h.snapshots()).toBe(0)
    } finally { await h.close() }
  })
  it('真实快照数据库故障500保原对象stack，不伪装空导出', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE email_outbox RENAME TO unavailable_table')
      expect((await h.request()).status).toBe(500)
      expect(h.error().caught).toBeInstanceOf(Error); expect(h.error().caught).toBe(h.error().original)
      expect((h.error().caught as Error).stack).toBe(h.error().stack); expect(h.error().stack).toBeTruthy()
      expect(h.keys).toEqual(['export:owner'])
    } finally { await h.close() }
  })
  it('native导出factory不挂未迁DELETE且账号/账务/会话零写', async () => {
    const h = await setup(backend)
    try {
      const before = await h.database.query('SELECT id,status,credits FROM users ORDER BY id')
      const sessions = await h.database.query('SELECT id FROM sessions ORDER BY id')
      expect((await h.request('/api/account', 'owner', 'DELETE')).status).toBe(404)
      expect(await h.database.query('SELECT id,status,credits FROM users ORDER BY id')).toEqual(before)
      expect(await h.database.query('SELECT id FROM sessions ORDER BY id')).toEqual(sessions)
      expect(h.keys).toEqual([]); expect(h.snapshots()).toBe(0)
    } finally { await h.close() }
  })
})
it('默认Workers原生导出逐请求D1与限流，旧delete adapter保独立默认组合', async () => {
  const h = await setup('d1', true)
  try {
    const response = await h.request(); expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ account: { id: 'owner' } })
    h.deny(); expect((await h.request()).status).toBe(429)
    expect(h.keys).toEqual(['export:owner', 'export:owner'])
    // 真实有效续费订阅让默认旧DELETE返回其原业务409，证明仍注册且未进入媒体删除。
    expect((await h.request('/api/account', 'owner', 'DELETE')).status).toBe(409)
  } finally { await h.close() }
})
