import { describe, expect, it } from 'vitest'
import { createD1RefundStore } from '../../src/server/platform/database/d1-refund-store'
import { createPostgresRefundStore } from '../../src/server/platform/database/postgres-refund-store'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { createD1CreditTransactions } from '../../src/server/platform/database/d1-transactions'
import { createPostgresCreditTransactions } from '../../src/server/platform/database/postgres-transactions'
import { processPaymentEvent } from '../../src/server/orders'
import type { RefundCommand } from '../../src/server/payments/refund-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const seed = { userId: 'buyer', orderId: 'order', generationId: 'generation' }, now = '2026-10-27T00:00:00.000Z'
/** 所有购买与邀请奖励由真实统一付款入口产生，不直接修改余额或批次。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  await h.seed(seed)
  await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('admin','admin@example.com','2026'),('inviter','inviter@example.com','2026')")
  await h.database.execute(`INSERT INTO referrals(invitee_id,inviter_id,status,created_at) VALUES ('buyer','inviter','pending','${now}')`)
  await processPaymentEvent({ store: createPaymentStore(h.d1 ? { backend: 'd1', database: h.d1 } : { backend: 'postgres', pool: h.pool! }),
    siteDomain: 'local', expectedProductId: () => null, referralCredits: async () => 5, notifyPaid: async () => {} }, 'mock',
  { kind: 'paid', eventId: 'paid', eventType: 'paid', orderId: 'order', providerOrderId: null, providerPaymentId: 'payment', paidAmount: '1', paidCurrency: 'USD', paidAmountCents: 100 }, '{}')
  return { ...h, store: h.d1 ? createD1RefundStore(h.d1) : createPostgresRefundStore(h.pool!) }
}
/** 新后台动作ID与稳定业务退款键分离，重复结果也必须写动作审计。 */
function command(auditId: string, key = 'partial', amountCents: number | null = 40): RefundCommand {
  return { orderId: 'order', now, refund: { refundKey: key, amountCents, note: 'admin: support' },
    adminAudit: { auditId, adminUserId: 'admin', detail: { note: 'support', amountCents, status: 'forged', refunded: 'forged' } } }
}
/** 比较所有受退款影响的表，包含原生断言表，失败不能残留半笔业务。 */
async function snapshot(h: Awaited<ReturnType<typeof setup>>) {
  return Promise.all(['users', 'orders', 'credit_ledger', 'credit_grants', 'credit_allocations', 'referrals', 'payment_events', 'admin_audit', ...(h.d1 ? ['refund_guard', 'referral_guard'] : [])]
    .map(table => h.database.query(`SELECT * FROM ${table} ORDER BY 1`)))
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}后台退款同事务动作审计`, () => {
  it('部分/重复/全额动作均审计，结果可信；邀请首退整笔回收，webhook无admin不新增审计', async () => {
    const h = await setup(backend)
    try {
      expect(await h.store.refund(command('aud_partial'))).toMatchObject({ status: 'processed' })
      expect(await h.read(seed)).toMatchObject({ balance: 6, ledger: 6, grants: 6, order: 'paid' })
      expect(await h.database.first("SELECT credits FROM users WHERE id='inviter'")).toEqual({ credits: 0 })
      expect(await h.database.first('SELECT status FROM referrals')).toEqual({ status: 'reversed' })
      expect(await h.store.refund(command('aud_duplicate'))).toMatchObject({ status: 'duplicate' })
      expect(await h.store.refund(command('aud_full', 'full', null))).toMatchObject({ status: 'processed' })
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0, order: 'refunded' })
      const audits = await h.database.query<{ id: string; admin_user_id: string; action: string; target_type: string; target_id: string; created_at: string; detail: string }>('SELECT * FROM admin_audit ORDER BY id')
      expect(audits).toHaveLength(3)
      for (const row of audits) expect(row).toMatchObject({ admin_user_id: 'admin', action: 'order.refund', target_type: 'order', target_id: 'order', created_at: now })
      expect(audits.map(row => [row.id, JSON.parse(row.detail)])).toEqual([
        ['aud_duplicate', { note: 'support', amountCents: 40, status: 'duplicate', refunded: false }],
        ['aud_full', { note: 'support', amountCents: null, status: 'processed', refunded: true }],
        ['aud_partial', { note: 'support', amountCents: 40, status: 'processed', refunded: true }],
      ])
      const { adminAudit: _, ...webhook } = command('unused', 'full', null)
      const event = { provider: 'mock' as const, eventId: 'refund-event', eventType: 'refunded', orderId: 'order', status: 'processed' as const, error: null, payload: '{}', now }
      expect(await h.store.refund({ ...webhook, event })).toMatchObject({ status: 'duplicate' })
      expect(await h.store.refund({ ...webhook, event })).toMatchObject({ status: 'duplicate' })
      expect(await h.database.query('SELECT id FROM admin_audit')).toHaveLength(3)
      expect(await h.store.seen('mock', event.eventId)).toBe('processed')
    } finally { await h.close() }
  })
  for (const same of [true, false]) it(`${same ? '同键' : '不同键'}真实并发，购买回收封顶且两动作ID各审计一次`, async () => {
    const h = await setup(backend), blocker = await h.pool?.connect()
    let pending: Promise<unknown> | undefined
    try {
      if (blocker) {
        await blocker.query('BEGIN'); await blocker.query("SELECT id FROM users WHERE id='buyer' FOR UPDATE")
      }
      pending = Promise.all([h.store.refund(command('aud_a', 'a', 80)), h.store.refund(command('aud_b', same ? 'a' : 'b', 80))])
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
      await pending
      expect(await h.read(seed)).toMatchObject({ balance: same ? 2 : 0, ledger: same ? 2 : 0, grants: same ? 2 : 0 })
      const audits = await h.database.query<{ id: string; detail: string }>('SELECT id,detail FROM admin_audit ORDER BY id')
      expect(audits.map(row => row.id)).toEqual(['aud_a', 'aud_b'])
      expect(audits.map(row => JSON.parse(row.detail).status).sort()).toEqual(same ? ['duplicate', 'processed'] : ['processed', 'processed'])
      expect(await h.database.first('SELECT refunded_amount_cents,refunded_credits FROM orders')).toEqual({ refunded_amount_cents: same ? 80 : 100, refunded_credits: same ? 8 : 10 })
    } finally { if (blocker) { await blocker.query('ROLLBACK'); blocker.release() }; await pending?.catch(() => {}); await h.close() }
  }, 15000)
  it('买家与邀请人已消费时实际扣回封顶零，规划退款仍按累计比例结案并审计', async () => {
    const h = await setup(backend)
    try {
      const credits = h.d1 ? createD1CreditTransactions(h.d1) : createPostgresCreditTransactions(h.pool!)
      for (const [userId, delta] of [['buyer', -8], ['inviter', -4]] as const) await credits.execute({ accountIds: [userId], steps: [{ kind: 'ledger', entry: {
        userId, delta, reason: 'generation', refId: 'generation', idempotencyKey: `fixture:spend:${userId}`,
      } }] })
      await h.store.refund(command('aud_cap', 'cap', 80))
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0 })
      expect(await h.database.query("SELECT delta FROM credit_ledger WHERE reason IN ('order_refund','referral_refund') ORDER BY reason")).toEqual([{ delta: -2 }, { delta: -1 }])
      expect(await h.database.first("SELECT credits FROM users WHERE id='inviter'")).toEqual({ credits: 0 })
      expect(await h.database.first('SELECT refunded_credits,refunded_amount_cents FROM orders')).toEqual({ refunded_credits: 8, refunded_amount_cents: 80 })
      expect(await h.database.query('SELECT id FROM admin_audit')).toEqual([{ id: 'aud_cap' }])
    } finally { await h.close() }
  })
  for (const kind of ['check', 'unique']) for (const duplicate of [false, true]) it(`${kind}尾审计失败${duplicate ? '重复动作' : '实际退款'}也不吞错，原对象stack且全表回滚`, async () => {
    const h = await setup(backend)
    try {
      if (duplicate) await h.store.refund(command('aud_first'))
      if (kind === 'unique') {
        await h.database.execute('CREATE UNIQUE INDEX admin_refund_unique ON admin_audit(action,target_id)')
        if (!duplicate) await h.database.execute("INSERT INTO admin_audit VALUES ('old','admin','order.refund','order','order',NULL,'old')")
      } else if (h.d1) {
        await h.database.execute('CREATE TABLE audit_guard(ok INTEGER CONSTRAINT admin_refund_check CHECK(ok=1))')
        await h.database.execute('CREATE TRIGGER audit_tail BEFORE INSERT ON admin_audit BEGIN INSERT INTO audit_guard VALUES(0); END')
      } else await h.database.execute("ALTER TABLE admin_audit ADD CONSTRAINT admin_refund_check CHECK(action<>'order.refund') NOT VALID")
      const before = await snapshot(h)
      let original: unknown
      const d1 = h.d1 && new Proxy(h.d1, { get(target, key) {
        if (key === 'batch') return async (statements: D1PreparedStatement[]) => { try { return await target.batch(statements) } catch (error) { original = error; throw error } }
        const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value
      } })
      const pg = h.pool && new Proxy(h.pool, { get(target, key) {
        if (key === 'connect') return async () => {
          const client = await target.connect()
          return new Proxy(client, { get(c, k) {
            if (k === 'query') return async (sql: string, parameters?: unknown[]) => { try { return await c.query(sql, parameters) } catch (error) { original = error; throw error } }
            const value = Reflect.get(c, k); return typeof value === 'function' ? value.bind(c) : value
          } })
        }
        const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value
      } })
      const store = d1 ? createD1RefundStore(d1) : createPostgresRefundStore(pg!)
      const error = await store.refund(command('aud_failure')).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error); expect(error).toBe(original); expect((error as Error).stack).toBeTruthy()
      if (h.d1) expect((error as Error).message).toContain(kind === 'check' ? 'CHECK constraint failed: admin_refund_check' : 'UNIQUE constraint failed: admin_audit.action, admin_audit.target_id')
      else expect(error).toMatchObject({ code: kind === 'check' ? '23514' : '23505', constraint: kind === 'check' ? 'admin_refund_check' : 'admin_refund_unique' })
      expect(await snapshot(h)).toEqual(before)
    } finally { await h.close() }
  })
})
