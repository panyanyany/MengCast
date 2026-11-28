import { describe, expect, it } from 'vitest'
import { createD1AdminOrderQueryStore, createPostgresAdminOrderQueryStore } from '../../src/server/platform/database/admin-order-query-store'
import { ledgerStatements, type LedgerEntry } from '../../src/server/credits'
import { withPostgresAccountTransaction } from '../../src/server/platform/database/postgres-transactions'
import { applyPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const page = { limit: 50, offset: 0 }
/** 每例独立原生库，用户余额只通过真实账务入口建立。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  const p = (i: number) => h.d1 ? '?' : `$${i}`
  await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('u','Mixed@example.com','2026'),('v','other@example.com','2026'),('old-admin','old@example.com','2026')")
  for (let i = 0; i < 6; i++) await h.database.execute(`INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,status,provider_payment_id,provider_order_id,created_at,updated_at)
    VALUES (${Array.from({ length: 12 }, (_, j) => p(j + 1)).join(',')})`,
  [`o-${i}`, i < 3 ? 'u' : 'v', i % 2 ? 'dodo' : 'mock', 'starter', 7, 100, 'USD', i % 3 ? 'paid' : 'pending', `payment-${i}`, `remote-${i}`, `2026-01-0${i + 1}`, '2026'])
  const store = h.d1 ? createD1AdminOrderQueryStore(h.d1) : createPostgresAdminOrderQueryStore(h.pool!)
  return { ...h, p, store }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}后台订单原生查询`, () => {
  it('跨用户列表保留完整订单字段、固定时间降序及绑定分页', async () => {
    const h = await setup(backend)
    try {
      const rows = await h.store.listOrders(page)
      expect(rows.map(row => row.id)).toEqual(['o-5', 'o-4', 'o-3', 'o-2', 'o-1', 'o-0'])
      expect(rows[0]).toMatchObject({ user_id: 'v', user_email: 'other@example.com', amount_cents: 100, credits: 7, provider_payment_id: 'payment-5' })
      expect(rows[5]).toMatchObject({ user_id: 'u', user_email: 'Mixed@example.com' })
      expect((await h.store.listOrders({ limit: 2, offset: 2 })).map(row => row.id)).toEqual(['o-3', 'o-2'])
      expect(await h.store.listOrders({ limit: 2, offset: 10 })).toEqual([])
    } finally { await h.close() }
  })
  it('组合status/provider与邮箱/订单/支付号搜索，通配符和大小写保留且注入文本无效', async () => {
    const h = await setup(backend)
    try {
      const ids = async (q?: string, extra = {}) => (await h.store.listOrders({ ...page, q, ...extra })).map(row => row.id)
      expect(await ids(' MIXED ', { status: 'paid', provider: 'dodo' })).toEqual(['o-1'])
      expect(await ids('o-4')).toEqual(['o-4'])
      expect(await ids('payment-3')).toEqual(['o-3'])
      expect(await ids('remote-2')).toEqual(['o-2'])
      expect(await ids('%@example.com')).toHaveLength(6)
      expect(await ids("' OR 1=1 --")).toEqual([])
      expect(await ids(undefined, { status: "paid' OR 1=1 --" })).toEqual([])
      expect(await ids(undefined, { provider: "mock' OR 1=1 --" })).toEqual([])
    } finally { await h.close() }
  })
  it('空详情子集保留、缺失和恶意订单号为null，仍返回其它用户订单', async () => {
    const h = await setup(backend)
    try {
      expect(await h.store.findOrderDetail('missing')).toBeNull()
      expect(await h.store.findOrderDetail("o-0' OR 1=1 --")).toBeNull()
      expect(await h.store.findOrderDetail('o-4')).toMatchObject({ order: { id: 'o-4', user_id: 'v', user_email: 'other@example.com', user_credits: 0 }, events: [], ledger: [], audit: [], emails: [] })
    } finally { await h.close() }
  })
  it('详情按原时间线排序，事件无payload/邮件无params，已删除管理员保留null摘要', async () => {
    const h = await setup(backend)
    try {
      const entries: LedgerEntry[] = [
        { userId: 'u', delta: 7, reason: 'purchase', refId: 'o-0', idempotencyKey: 'fixture:order:grant' },
        { userId: 'u', delta: -2, reason: 'admin_adjust', refId: 'o-0', idempotencyKey: 'fixture:order:debit' },
        { userId: 'v', delta: 4, reason: 'admin_adjust', refId: 'o-4', idempotencyKey: 'fixture:order:foreign' },
      ]
      for (const [i, entry] of entries.entries()) {
        const now = `2026-02-0${i + 1}`
        if (h.d1) await h.d1.batch(ledgerStatements(h.d1, entry, now))
        else await withPostgresAccountTransaction(h.pool!, [entry.userId], db => applyPostgresLedger(db, entry, now))
      }
      for (const [id, order, created] of [['event-new', 'o-0', '2026-03'], ['event-old', 'o-0', '2026-02'], ['event-other', 'o-4', '2026-01']])
        await h.database.execute(`INSERT INTO payment_events(id,provider,event_id,event_type,order_id,status,error,payload,created_at) VALUES (${Array.from({ length: 9 }, (_, i) => h.p(i + 1)).join(',')})`,
          [id, 'mock', id, 'paid', order, 'failed', 'diagnostic', 'PRIVATE_CUSTOMER_PAYLOAD', created])
      for (const [id, admin, target, type, created] of [['audit-new', 'old-admin', 'o-0', 'order', '2026-03'], ['audit-old', 'u', 'o-0', 'order', '2026-02'], ['audit-other', 'u', 'o-4', 'order', '2026-01'], ['audit-wrong', 'u', 'o-0', 'user', '2026-01']])
        await h.database.execute(`INSERT INTO admin_audit VALUES (${Array.from({ length: 7 }, (_, i) => h.p(i + 1)).join(',')})`, [id, admin, 'order.reconcile', type, target, '{}', created])
      await h.database.execute("DELETE FROM users WHERE id='old-admin'")
      const keys = ['purchase:o-0', 'refund:o-0', 'nested:x:o-0', 'purchase:o-0-extra', 'o-0', 'purchase:o-4']
      for (const [i, key] of keys.entries()) await h.database.execute(`INSERT INTO email_outbox(id,dedupe_key,template,to_email,status,last_error,params,next_attempt_at,created_at,sent_at)
        VALUES (${Array.from({ length: 10 }, (_, j) => h.p(j + 1)).join(',')})`,
      [`email-${i}`, key, 'payment_received', 'u@example.com', 'failed', 'delivery diagnostic', 'PRIVATE_MAIL_PARAMS', '2026', `2026-04-0${6 - i}`, null])
      const detail = await h.store.findOrderDetail('o-0')
      expect(detail?.order).toMatchObject({ id: 'o-0', user_email: 'Mixed@example.com', user_credits: 5, currency: 'USD', refunded_amount_cents: 0 })
      expect(detail?.events.map(row => row.id)).toEqual(['event-old', 'event-new'])
      expect(detail?.events[0]).toEqual({ id: 'event-old', provider: 'mock', event_id: 'event-old', event_type: 'paid', status: 'failed', error: 'diagnostic', created_at: '2026-02' })
      expect(detail?.ledger.map(row => row.delta)).toEqual([7, -2])
      expect(Object.keys(detail!.ledger[0]).sort()).toEqual(['id', 'delta', 'reason', 'note', 'created_at'].sort())
      expect(detail?.audit.map(row => [row.id, row.admin_email])).toEqual([['audit-old', 'Mixed@example.com'], ['audit-new', null]])
      expect(detail?.emails.map(row => row.id)).toEqual(['email-2', 'email-1', 'email-0'])
      expect(detail?.emails[0]).toMatchObject({ template: 'payment_received', to_email: 'u@example.com', status: 'failed', last_error: 'delivery diagnostic', sent_at: null })
      expect(Object.keys(detail!.emails[0]).sort()).toEqual(['id', 'template', 'to_email', 'status', 'last_error', 'created_at', 'sent_at'].sort())
      expect(JSON.stringify(detail)).not.toContain('PRIVATE_')
      expect(await h.database.first("SELECT credits FROM users WHERE id='u'")).toEqual({ credits: 5 })
      expect(await h.database.query("SELECT remaining FROM credit_grants WHERE user_id='u'")).toEqual([{ remaining: 5 }])
    } finally { await h.close() }
  })
  it('原始订单预检只读订单表，存在/缺失/注入及跨用户均按绑定处理', async () => {
    const h = await setup(backend)
    try {
      expect(await h.store.findOrder('missing')).toBeNull()
      expect(await h.store.findOrder("o-0' OR 1=1 --")).toBeNull()
      for (const table of ['payment_events', 'admin_audit', 'email_outbox']) await h.database.execute(`ALTER TABLE ${table} RENAME TO unavailable_${table}`)
      const order = await h.store.findOrder('o-0')
      expect(order).toMatchObject({ id: 'o-0', user_id: 'u', status: 'pending', credits: 7, provider_payment_id: 'payment-0' })
      expect(order).not.toHaveProperty('user_email')
      expect(await h.store.findOrder('o-4')).toMatchObject({ id: 'o-4', user_id: 'v' })
    } finally { await h.close() }
  })
  it('真实未知缺表错误保留驱动原对象及stack，不回空列表/详情', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE payment_events RENAME TO missing_payment_events')
      let original: unknown
      const observedD1 = h.d1 && new Proxy(h.d1, { get(target, key) {
        if (key === 'prepare') return (sql: string) => {
          const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, { get(s, k) {
            if (k === 'bind') return (...values: unknown[]) => wrap(s.bind(...values))
            if (k === 'all' || k === 'first') return async () => { try { return await s[k]() } catch (error) { original = error; throw error } }
            const value = Reflect.get(s, k); return typeof value === 'function' ? value.bind(s) : value
          } })
          return wrap(target.prepare(sql))
        }
        const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value
      } })
      const observedPg = h.pool && { async query(sql: string, parameters?: unknown[]) {
        try { return await h.pool!.query(sql, parameters) } catch (error) { original = error; throw error }
      } }
      const store = observedD1 ? createD1AdminOrderQueryStore(observedD1) : createPostgresAdminOrderQueryStore(observedPg!)
      const error = await store.findOrderDetail('o-0').catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error)
      expect(error).toBe(original)
      expect((error as Error).stack).toContain('payment_events')
      await h.database.execute('ALTER TABLE orders RENAME TO missing_orders')
      const listError = await store.listOrders(page).catch((error: unknown) => error)
      expect(listError).toBeInstanceOf(Error)
      expect(listError).toBe(original)
      expect((listError as Error).stack).toContain('orders')
    } finally { await h.close() }
  })
})
