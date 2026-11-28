import { createAdminGenerationActionRoutes as workersCreateAdminGenerationActionRoutes } from '../../src/server/platform/workers-admin-generations-routes'
import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { describe, expect, it } from 'vitest'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import { createAdminGenerationActionRoutes } from '../../src/server/admin-routes/generations'

import { createD1GenerationFailureStore } from '../../src/server/platform/database/d1-generation-failure-store'
import { createPostgresGenerationFailureStore } from '../../src/server/platform/database/postgres-generation-failure-store'
import { createD1AdminAuditStore, createPostgresAdminAuditStore } from '../../src/server/platform/database/admin-audit-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import { createD1CreditTransactions } from '../../src/server/platform/database/d1-transactions'
import { createPostgresCreditTransactions } from '../../src/server/platform/database/postgres-transactions'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const origin = 'http://localhost', seed = { userId: 'member', orderId: 'order', generationId: 'job' }
/** 真实两批扣费分配与会话；通知读独立查询观察已提交状态，不注入假失败业务。 */
async function setup(backend: BusinessBackend, defaults = false) {
  const h = await createBusinessHarness(backend)
  await h.seed(seed)
  await h.database.execute("INSERT INTO users(id,email,role,created_at) VALUES ('admin','admin@example.com','admin','2020')")
  await h.database.execute("UPDATE generations SET status='processing' WHERE id='job'")
  const transactions = h.d1 ? createD1CreditTransactions(h.d1) : createPostgresCreditTransactions(h.pool!)
  for (const [id, delta] of [['first', 5], ['second', 7]] as const) await transactions.execute({ accountIds: ['member'], steps: [{ kind: 'ledger', entry: {
    userId: 'member', delta, reason: 'admin_adjust', idempotencyKey: `fixture:grant:${id}`, expiresAt: '2099-01-01',
  } }] })
  await transactions.execute({ accountIds: ['member'], steps: [{ kind: 'ledger', entry: {
    userId: 'member', delta: -10, reason: 'generation', refId: 'job', idempotencyKey: 'generation:job',
  } }] })
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  for (const id of ['admin', 'member']) await sessions.create({ id: await sha256Hex(id), userId: id, expiresAt: '2099', createdAt: '2026', userAgent: null, ip: null })
  const store = h.d1 ? createD1GenerationFailureStore(h.d1) : createPostgresGenerationFailureStore(h.pool!)
  const audit = h.d1 ? createD1AdminAuditStore(h.d1) : createPostgresAdminAuditStore(h.pool!)
  const fail = store.fail.bind(store), append = audit.append.bind(audit)
  let caught: unknown, original: unknown, notificationError: unknown
  const notifications: Array<Awaited<ReturnType<typeof h.read>>> = [], timeline: string[] = []
  store.fail = async c => { try { return await fail(c) } catch (error) { original = error; throw error } }
  audit.append = async c => { timeline.push('audit'); try { await append(c) } catch (error) { original = error; throw error } }
  const host = new Hono<AppContext>()
  host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
    (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  host.use('*', async (c, next) => {
    c.set('authentication', { sessions, signup, adminEmails: [], readLoginSettings: async () => ({ signupBonusCredits: 0, signupBonusValidDays: 0, referralRewardCredits: 0 }) })
    if (c.req.header('origin') !== origin) throw new ApiError(403, 'bad_origin')
    c.set('user', await loadSessionUser(c)); await next()
  })
  host.route('/admin', defaults ? workersCreateAdminGenerationActionRoutes() : createAdminGenerationActionRoutes<AppContext>({
    failure: { store, async notifyFinished(id) {
      timeline.push('notify'); expect(id).toBe('job'); notifications.push(await h.read(seed))
      if (notificationError) throw notificationError
    } }, audit,
  }))
  const request = (id = 'job', user = 'admin', requestOrigin = origin) => host.request(`${origin}/admin/generations/${id}/fail`, {
    method: 'POST', headers: { origin: requestOrigin, cookie: user ? `sid=${user}` : '' },
  }, (defaults ? { APP_ENV: 'development', DB: h.d1 } : {}) as unknown as Env)
  return { ...h, request, notifications, timeline, caught: () => caught, original: () => original, failNotification: (error: unknown) => { notificationError = error } }
}
/** 整笔状态/三账/审计快照，不能用单个返回码证明回滚。 */
async function snapshot(h: Awaited<ReturnType<typeof setup>>) {
  return Promise.all(['users', 'generations', 'credit_ledger', 'credit_grants', 'credit_allocations', 'admin_audit'].map(table => h.database.query(`SELECT * FROM ${table} ORDER BY 1`)))
}
/** 真实尾部CHECK/UNIQUE约束，分别放在原子退款和独立审计边界。 */
async function fault(h: Awaited<ReturnType<typeof setup>>, target: 'refund' | 'audit', kind: 'check' | 'unique') {
  if (target === 'audit' && kind === 'unique') {
    await h.database.execute('CREATE UNIQUE INDEX generation_audit_unique ON admin_audit(action,target_id)')
    await h.database.execute("INSERT INTO admin_audit VALUES ('old','admin','generation.fail','generation','job',NULL,'2020')")
    return
  }
  if (kind === 'check') await h.database.execute(`CREATE TABLE http_generation_${target}_guard(ok INTEGER CONSTRAINT generation_${target}_check CHECK(ok=1))`)
  const write = kind === 'check' ? `INSERT INTO http_generation_${target}_guard VALUES(0);` : "INSERT INTO users(id,email,created_at) VALUES ('collision','member@example.com','2020');"
  const table = target === 'audit' ? 'admin_audit' : 'users', event = target === 'audit' ? 'INSERT' : 'UPDATE OF credits'
  if (h.d1) await h.database.execute(`CREATE TRIGGER reject_${target} BEFORE ${event} ON ${table} BEGIN ${write} END`)
  else {
    await h.database.execute(`CREATE FUNCTION reject_${target}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${write} RETURN NEW; END $$`)
    await h.database.execute(`CREATE TRIGGER reject_${target} BEFORE ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION reject_${target}()`)
  }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}后台失败HTTP`, () => {
  it('会话、管理员和CSRF拒绝先于native退款/通知/审计且零写入', async () => {
    const h = await setup(backend)
    try {
      const before = await snapshot(h)
      expect((await h.request('job', '')).status).toBe(401); expect((await h.request('job', 'member')).status).toBe(403)
      expect((await h.request('job', 'admin', 'https://wrong')).status).toBe(403)
      expect(await snapshot(h)).toEqual(before); expect(h.timeline).toEqual([])
    } finally { await h.close() }
  })
  it('失败退款原路恢复两批，提交后通知，重复仅追加独立审计', async () => {
    const h = await setup(backend)
    try {
      const allocations = await h.database.query('SELECT * FROM credit_allocations ORDER BY grant_id')
      expect(await (await h.request()).json()).toEqual({ ok: true })
      expect(await h.read(seed)).toMatchObject({ balance: 12, ledger: 12, grants: 12, generation: 'failed' })
      expect(await h.database.first('SELECT refunded,error_code,error_message FROM generations')).toEqual({ refunded: 1, error_code: 'admin_failed', error_message: 'Marked failed by admin' })
      const grants = await h.database.query<{ amount: number; remaining: number; expires_at: string }>('SELECT amount,remaining,expires_at FROM credit_grants')
      expect(grants).toHaveLength(2); for (const grant of grants) expect(grant).toMatchObject({ remaining: grant.amount, expires_at: '2099-01-01' })
      expect(await h.database.query('SELECT * FROM credit_allocations ORDER BY grant_id')).toEqual(allocations)
      expect(h.notifications).toEqual([expect.objectContaining({ balance: 12, ledger: 12, grants: 12, generation: 'failed' })])
      expect(h.timeline).toEqual(['notify', 'audit'])
      expect((await h.request()).status).toBe(200); expect(h.timeline).toEqual(['notify', 'audit', 'audit'])
      expect(await h.database.query('SELECT action,target_type,target_id,detail FROM admin_audit')).toEqual([
        { action: 'generation.fail', target_type: 'generation', target_id: 'job', detail: null }, { action: 'generation.fail', target_type: 'generation', target_id: 'job', detail: null },
      ])
      expect(await h.database.query("SELECT delta FROM credit_ledger WHERE idempotency_key='generation_refund:job'")).toEqual([{ delta: 10 }])
    } finally { await h.close() }
  })
  it('missing与succeeded仍返回ok并逐动作审计，无退款或通知', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute("UPDATE generations SET status='succeeded' WHERE id='job'")
      const before = await h.read(seed)
      expect(await (await h.request('missing')).json()).toEqual({ ok: true }); expect(await (await h.request()).json()).toEqual({ ok: true })
      expect(await h.read(seed)).toEqual(before); expect(h.notifications).toEqual([])
      expect(await h.database.query('SELECT target_id FROM admin_audit ORDER BY target_id')).toEqual([{ target_id: 'job' }, { target_id: 'missing' }])
    } finally { await h.close() }
  })
  it('两个真实并发请求只退款通知一次且各动作独立审计', async () => {
    const h = await setup(backend), blocker = await h.pool?.connect()
    let pending: Promise<Response[]> | undefined
    try {
      if (blocker) { await blocker.query('BEGIN'); await blocker.query("SELECT id FROM users WHERE id='member' FOR UPDATE") }
      pending = Promise.all([h.request(), h.request()])
      if (blocker) {
        const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid, deadline = Date.now() + 5000
        let waiting = false
        while (Date.now() < deadline) {
          const result = await h.pool!.query(`WITH RECURSIVE waiting(pid) AS (SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))
            UNION SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid=ANY(pg_blocking_pids(a.pid))) SELECT count(*)::integer AS n FROM waiting`, [pid])
          if (result.rows[0].n >= 2) { waiting = true; break }
          await new Promise<void>(resolve => setImmediate(resolve))
        }
        expect(waiting).toBe(true); await blocker.query('COMMIT')
      }
      expect((await pending).map(response => response.status)).toEqual([200, 200])
      expect(await h.read(seed)).toMatchObject({ balance: 12, ledger: 12, grants: 12, generation: 'failed' })
      expect(h.notifications).toHaveLength(1); expect(await h.database.query('SELECT id FROM admin_audit')).toHaveLength(2)
    } finally { if (blocker) { await blocker.query('ROLLBACK'); blocker.release() }; await pending?.catch(() => {}); await h.close() }
  }, 15000)
  for (const kind of ['check', 'unique'] as const) it(`原生退款尾${kind}失败全回滚，不通知或审计，原错到500`, async () => {
    const h = await setup(backend)
    try {
      await fault(h, 'refund', kind)
      const before = await snapshot(h)
      expect((await h.request()).status).toBe(500); expect(h.caught()).toBe(h.original()); expect((h.caught() as Error).stack).toBeTruthy()
      expect(await snapshot(h)).toEqual(before); expect(h.timeline).toEqual([])
    } finally { await h.close() }
  })
  it('通知异常保留原错，退款已提交；重复请求不重复退款或通知但仍审计', async () => {
    const h = await setup(backend)
    try {
      const error = new Error('notification unavailable'); h.failNotification(error)
      expect((await h.request()).status).toBe(500); expect(h.caught()).toBe(error)
      expect(await h.read(seed)).toMatchObject({ balance: 12, ledger: 12, grants: 12, generation: 'failed' })
      expect(h.notifications).toHaveLength(1); expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
      expect((await h.request()).status).toBe(200); expect(h.notifications).toHaveLength(1)
      expect(await h.database.query('SELECT * FROM admin_audit')).toHaveLength(1)
    } finally { await h.close() }
  })
  for (const kind of ['check', 'unique'] as const) it(`通知后的独立审计${kind}失败不撤销已提交退款`, async () => {
    const h = await setup(backend)
    try {
      await fault(h, 'audit', kind)
      const before = await h.database.query('SELECT * FROM admin_audit')
      expect((await h.request()).status).toBe(500); expect(h.caught()).toBe(h.original()); expect((h.caught() as Error).stack).toBeTruthy()
      expect(await h.read(seed)).toMatchObject({ balance: 12, ledger: 12, grants: 12, generation: 'failed' })
      expect(h.timeline).toEqual(['notify', 'audit']); expect(h.notifications).toHaveLength(1)
      expect(await h.database.query('SELECT * FROM admin_audit')).toEqual(before)
      expect((await h.request()).status).toBe(500); expect(h.notifications).toHaveLength(1)
      expect(await h.read(seed)).toMatchObject({ balance: 12, ledger: 12, grants: 12 })
    } finally { await h.close() }
  })
})
it('默认Workers终态与缺失动作保留旧审计和ok契约', async () => {
  const h = await setup('d1', true)
  try {
    await h.database.execute("UPDATE generations SET status='succeeded' WHERE id='job'")
    expect((await h.request()).status).toBe(200); expect((await h.request('missing')).status).toBe(200)
    expect(await h.read(seed)).toMatchObject({ balance: 2, ledger: 2, grants: 2, generation: 'succeeded' })
    expect(await h.database.query('SELECT id FROM admin_audit')).toHaveLength(2)
  } finally { await h.close() }
})
