import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { app } from '#/server/app'
import { ledgerStatements } from '#/server/credits'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

const ORIGIN = 'http://localhost'
describe('上传与生成创建 HTTP 入口', () => {
  let sqlite: DatabaseSync
  let env: Env
  let cookie: string
  let userId: string
  const put = vi.fn()
  const send = vi.fn()
  // 所有请求经过公共鉴权、CSRF 与真实账务事务，不替换业务函数。
  const post = (path: string, body: unknown = {}) => app.request(`${ORIGIN}${path}`, {
    method: 'POST', headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
  }, env)
  const create = () => post('/api/generations', { uploadId: 'upl', durationId: 'short', locale: 'zh', consent: true })
  const count = (table: string) => sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()
  const balances = () => sqlite.prepare(`SELECT credits,
    (SELECT COALESCE(SUM(delta), 0) FROM credit_ledger WHERE user_id = users.id) AS ledger,
    (SELECT COALESCE(SUM(remaining), 0) FROM credit_grants WHERE user_id = users.id) AS grants FROM users`).get()
  beforeEach(async () => {
    sqlite = new DatabaseSync(':memory:')
    migrate(sqlite)
    put.mockReset(); send.mockReset()
    // 只在测试外部边界提供明确额度，保留真实准入与账务实现。
    env = { UPLOAD_LIMITER: { limit: async () => ({ success: true }) },
      GENERATE_LIMITER: { limit: async () => ({ success: true }) }, DB: d1Shim(sqlite), KV: kvShim(), MEDIA: { put }, VIDEO_QUEUE: { send },
      APP_ENV: 'development', SITE_URL: ORIGIN, VIDEO_PROVIDER: 'mock', ADMIN_EMAILS: '',
      SESSION_SECRET: 'test-session-secret-0123456789abcdef' } as unknown as Env
    const login = await post('/api/auth/dev-login', { email: 'generation@example.com' })
    cookie = login.headers.get('set-cookie')!.split(';')[0]!
    userId = (sqlite.prepare('SELECT id FROM users').get() as { id: string }).id
    sqlite.prepare(`INSERT INTO uploads (id, user_id, r2_key, content_type, size_bytes, created_at)
      VALUES ('upl', ?, 'uploads/test', 'image/png', 8, ?)`).run(userId, new Date().toISOString())
  })
  afterEach(() => { sqlite.close(); vi.restoreAllMocks() })

  it.each([undefined,false,'true'])('未明确同意(%s)时拒绝，余额与任务零写入', async consent => {
    const response = await post('/api/generations', { uploadId: 'upl',durationId: 'short',consent })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'consent_required' })
    expect(count('generations')).toEqual({ n: 0 })
    expect(count('credit_ledger')).toEqual({ n: 0 })
  })
  it('同意快照使用服务端中文原文，忽略客户端伪造文案', async () => {
    await env.DB.batch(ledgerStatements(env.DB, { userId,delta: 10,reason: 'purchase',idempotencyKey: 'order:consent' }))
    const response = await post('/api/generations', { uploadId: 'upl',durationId: 'short',consent: true,locale: 'zh',consentText: 'forged' })
    expect(response.status).toBe(201)
    const { consentText } = await import('#/server/consent')
    expect(sqlite.prepare('SELECT consent_at,consent_text FROM generations').get()).toEqual({ consent_at: expect.any(String),consent_text: await consentText('zh') })
  })

  it('拒绝冒充图片的文件，既不写存储也不登记上传', async () => {
    const form = new FormData()
    form.set('file', new File(['not an image'], 'image.png', { type: 'image/png' }))
    const request = new Request(`${ORIGIN}/api/uploads`, { method: 'POST', headers: { origin: ORIGIN, cookie }, body: form })
    request.headers.set('content-length', String((await request.clone().arrayBuffer()).byteLength))
    const response = await app.fetch(request, env)
    expect(response.status).toBe(415)
    expect(await response.json()).toMatchObject({ error: 'unsupported_file_type' })
    expect(put).not.toHaveBeenCalled()
    expect(count('uploads')).toEqual({ n: 1 })
  })

  it('余额不足时整体回滚生成记录、流水与批次，不发送任务', async () => {
    const response = await create()
    expect(response.status).toBe(402)
    expect(await response.json()).toMatchObject({ error: 'insufficient_credits' })
    expect(count('generations')).toEqual({ n: 0 })
    expect(count('credit_ledger')).toEqual({ n: 0 })
    expect(balances()).toEqual({ credits: 0, ledger: 0, grants: 0 })
    expect(send).not.toHaveBeenCalled()
  })

  it('入队失败返回503，并按原扣费批次退款且保留失败任务', async () => {
    await env.DB.batch(ledgerStatements(env.DB, { userId, delta: 10, reason: 'purchase', idempotencyKey: 'order:test' }))
    send.mockRejectedValue(new Error('test queue offline'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const response = await create()
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: 'queue_unavailable' })
    expect(sqlite.prepare('SELECT status, refunded, error_code FROM generations').get())
      .toEqual({ status: 'failed', refunded: 1, error_code: 'enqueue_failed' })
    expect(sqlite.prepare('SELECT delta FROM credit_ledger ORDER BY rowid').all()).toEqual([{ delta: 10 }, { delta: -6 }, { delta: 6 }])
    expect(balances()).toEqual({ credits: 10, ledger: 10, grants: 10 })
  })

  it('真实预检后活跃名额变化仍返回429，不创建第四项或扣费入队', async () => {
    await env.DB.batch(ledgerStatements(env.DB, { userId, delta: 10, reason: 'purchase', idempotencyKey: 'order:test' }))
    // 历史容量样本只用于计数；在真实生成批次执行前插入第三项，制造预检后的竞争。
    const insertActive = (id: string) => sqlite.prepare(`INSERT INTO generations(id,user_id,template_id,duration_id,
      duration_seconds,credits_cost,upload_id,status,provider,created_at,updated_at)
      VALUES (?,?,'style','short',5,0,'upl','queued','mock',?,?)`).run(id, userId, new Date().toISOString(), new Date().toISOString())
    insertActive('one'); insertActive('two')
    const batch = env.DB.batch.bind(env.DB)
    let injected = false
    env.DB.batch = async (statements) => {
      if (!injected) { injected = true; insertActive('third') }
      return batch(statements)
    }
    const response = await create()
    expect(response.status).toBe(429)
    expect(await response.json()).toMatchObject({ error: 'too_many_active_jobs' })
    expect(injected).toBe(true)
    expect(count('generations')).toEqual({ n: 3 })
    expect(balances()).toEqual({ credits: 10, ledger: 10, grants: 10 })
    expect(count('credit_allocations')).toEqual({ n: 0 })
    expect(send).not.toHaveBeenCalled()
  })

  it('真实未知账务尾部CHECK返回500，不误报余额不足或日限', async () => {
    await env.DB.batch(ledgerStatements(env.DB, { userId, delta: 10, reason: 'purchase', idempotencyKey: 'order:test' }))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    sqlite.exec(`CREATE TABLE unknown_creation_guard(ok INTEGER CONSTRAINT unknown_creation_guard CHECK(ok=1));
      CREATE TRIGGER creation_fault BEFORE UPDATE OF credits ON users WHEN NEW.credits<OLD.credits
      BEGIN INSERT INTO unknown_creation_guard VALUES (0); END;`)
    const response = await create()
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'internal_error' })
    expect(count('generations')).toEqual({ n: 0 })
    expect(count('credit_allocations')).toEqual({ n: 0 })
    expect(count('credit_ledger')).toEqual({ n: 1 })
    expect(balances()).toEqual({ credits: 10, ledger: 10, grants: 10 })
    expect(send).not.toHaveBeenCalled()
    expect(log.mock.calls[0]?.[0]).toHaveProperty('message', expect.stringContaining('unknown_creation_guard'))
  })


  it('入队失败后的退款未知故障返回500，保留已借记任务而不冒充退款成功', async () => {
    await env.DB.batch(ledgerStatements(env.DB, { userId, delta: 10, reason: 'purchase', idempotencyKey: 'order:test' }))
    send.mockRejectedValue(new Error('test queue offline'))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    sqlite.exec(`CREATE TABLE unknown_refund_guard(ok INTEGER CONSTRAINT unknown_refund_guard CHECK(ok=1));
      CREATE TRIGGER refund_fault BEFORE UPDATE OF credits ON users WHEN NEW.credits>OLD.credits
      BEGIN INSERT INTO unknown_refund_guard VALUES (0); END;`)
    const response = await create()
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'internal_error' })
    expect(sqlite.prepare('SELECT status,refunded FROM generations').get()).toEqual({ status: 'queued', refunded: 0 })
    expect(sqlite.prepare('SELECT delta FROM credit_ledger ORDER BY rowid').all()).toEqual([{ delta: 10 }, { delta: -6 }])
    expect(balances()).toEqual({ credits: 4, ledger: 4, grants: 4 })
    expect(sqlite.prepare('SELECT amount FROM credit_allocations').all()).toEqual([{ amount: 6 }])
    expect(send).toHaveBeenCalledTimes(1)
    expect(log.mock.calls.at(-1)?.[0]).toHaveProperty('message', expect.stringContaining('unknown_refund_guard'))
  })

})
