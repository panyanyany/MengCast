import { describe, expect, it } from 'vitest'
import { createD1AdminOrderExportQueryStore, createPostgresAdminOrderExportQueryStore } from '../../src/server/platform/database/admin-report-query-store'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { createD1RefundStore } from '../../src/server/platform/database/d1-refund-store'
import { createPostgresRefundStore } from '../../src/server/platform/database/postgres-refund-store'
import { processPaymentEvent } from '../../src/server/orders'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const since = '2026-10-01T00:00:00.000Z'
const columns = ['id', 'email', 'provider', 'package_id', 'credits', 'amount_cents', 'currency', 'status', 'paid_amount_cents', 'paid_currency',
  'refunded_amount_cents', 'refunded_credits', 'source', 'medium', 'campaign', 'country', 'device', 'provider_payment_id', 'created_at', 'paid_at', 'refunded_at']
/** 真实订单付款及退款仍走统一入口，测试只调整创建与归因元数据。 */
async function setup(backend: BusinessBackend, seeded = true) {
  const h = await createBusinessHarness(backend)
  const store = h.d1 ? createD1AdminOrderExportQueryStore(h.d1) : createPostgresAdminOrderExportQueryStore(h.pool!)
  const p = (i: number) => h.d1 ? '?' : `$${i}`
  const payment = { store: createPaymentStore(h.d1 ? { backend: 'd1', database: h.d1 } : { backend: 'postgres', pool: h.pool! }),
    refunds: h.d1 ? createD1RefundStore(h.d1) : createPostgresRefundStore(h.pool!),
    siteDomain: 'local', expectedProductId: () => null, referralCredits: async () => 0, notifyPaid: async () => {} }
  if (seeded) for (const [id, created, paid, refund] of [['paid', since, true, 20], ['full', '2026-10-02', true, 100], ['pending', '2026-10-03', false, 0], ['failed', '2026-10-04', false, 0], ['old', '2026-09-30T23:59:59.999Z', true, 0]] as const) {
    await h.seed({ userId: id, orderId: id, generationId: id })
    if (paid) {
      await processPaymentEvent(payment, 'mock', { kind: 'paid', eventId: `paid:${id}`, eventType: 'paid', orderId: id, providerOrderId: null,
        providerPaymentId: `payment:${id}`, paidAmount: '1', paidCurrency: 'USD', paidAmountCents: 100 }, '{}')
      if (refund) await processPaymentEvent(payment, 'mock', { kind: 'refunded', eventId: `refund:${id}`, eventType: 'refunded', orderId: id,
        providerPaymentId: `payment:${id}`, refundId: `refund:${id}`, refundAmountCents: refund, originalAmountCents: 100 }, '{}')
      await h.database.execute(`UPDATE orders SET paid_at=${p(1)},refunded_at=${p(2)} WHERE id=${p(3)}`, [id === 'old' ? '2026-10-20' : '2020', refund ? '2026-10-05' : null, id])
    }
    await h.database.execute(`UPDATE orders SET created_at=${p(1)} WHERE id=${p(2)}`, [created, id])
    if (id === 'failed') await h.database.execute("UPDATE orders SET status='failed' WHERE id='failed'")
  }
  if (seeded) await h.database.execute("UPDATE orders SET source='=SUM(1)',medium='email',campaign='a,b',country='CN',device='desktop' WHERE id='paid'")
  return { ...h, store, p }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}后台订单导出查询`, () => {
  it('空集不虚构行或格式化表头', async () => {
    const h = await setup(backend, false)
    try { expect(await h.store.listOrders(since)).toEqual([]) } finally { await h.close() }
  })
  it('固定21列顺序/数字/NULL及原文本；全状态跨用户，created_at窗口独立paid_at', async () => {
    const h = await setup(backend)
    try {
      const rows = await h.store.listOrders(since)
      expect(rows.map(row => row.id)).toEqual(['failed', 'pending', 'full', 'paid'])
      for (const row of rows) expect(Object.keys(row)).toEqual(columns)
      expect(rows[3]).toEqual({ id: 'paid', email: 'paid@example.com', provider: 'mock', package_id: 'starter', credits: 10, amount_cents: 100,
        currency: 'USD', status: 'paid', paid_amount_cents: 100, paid_currency: 'USD', refunded_amount_cents: 20, refunded_credits: 2,
        source: '=SUM(1)', medium: 'email', campaign: 'a,b', country: 'CN', device: 'desktop', provider_payment_id: 'payment:paid',
        created_at: since, paid_at: '2020', refunded_at: '2026-10-05' })
      expect(rows[1]).toEqual({ id: 'pending', email: 'pending@example.com', provider: 'mock', package_id: 'starter', credits: 10, amount_cents: 100,
        currency: 'USD', status: 'pending', paid_amount_cents: null, paid_currency: null, refunded_amount_cents: 0, refunded_credits: 0,
        source: null, medium: null, campaign: null, country: null, device: null, provider_payment_id: null,
        created_at: '2026-10-03', paid_at: null, refunded_at: null })
      expect(rows[2]).toMatchObject({ status: 'refunded', refunded_amount_cents: 100, refunded_credits: 10 })
      expect(await h.store.listOrders('2099')).toEqual([])
      expect(await h.store.listOrders("2099' OR 1=1 --")).toEqual([])
      expect((await h.store.listOrders('')).map(row => row.id)).toEqual(['failed', 'pending', 'full', 'paid', 'old'])
      for (const id of ['paid', 'full', 'pending', 'failed', 'old']) {
        const balance = await h.read({ userId: id, orderId: id, generationId: id })
        expect(balance.balance).toBe(balance.ledger); expect(balance.balance).toBe(balance.grants)
      }
    } finally { await h.close() }
  })
  it('软删除用户仍参与INNER JOIN，真实FK阻止孤儿；合法删订单/用户后导出移除', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute("UPDATE users SET status='deleted' WHERE id='pending'")
      expect((await h.store.listOrders(since)).find(row => row.id === 'pending')?.email).toBe('pending@example.com')
      await expect(h.database.execute("DELETE FROM users WHERE id='pending'")).rejects.toThrow()
      expect((await h.store.listOrders(since)).find(row => row.id === 'pending')).toBeDefined()
      await h.database.execute("DELETE FROM orders WHERE id='pending'")
      await h.database.execute("DELETE FROM users WHERE id='pending'")
      expect((await h.store.listOrders(since)).map(row => row.id)).toEqual(['failed', 'full', 'paid'])
    } finally { await h.close() }
  })
  it('真实10001条待付订单按创建时间降序截到10000，不产生账务', async () => {
    const h = await setup(backend, false)
    try {
      await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('bulk','bulk@example.com','2020')")
      const rows = Array.from({ length: 10001 }, (_, i) => ({ id: `bulk${i}`, created_at: new Date(Date.parse(since)+i*1000).toISOString() }))
      const source = h.d1 ? "json_each(?) e" : 'json_to_recordset($1::json) AS e(id TEXT,created_at TEXT)'
      const id = h.d1 ? "json_extract(e.value,'$.id')" : 'e.id', created = h.d1 ? "json_extract(e.value,'$.created_at')" : 'e.created_at'
      await h.database.execute(`INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,created_at,updated_at)
        SELECT ${id},'bulk','mock','starter',10,100,'USD',${created},'2026' FROM ${source}`, [JSON.stringify(rows)])
      expect(Number((await h.database.first<{ n: unknown }>('SELECT COUNT(*) AS n FROM orders'))!.n)).toBe(10001)
      const result = await h.store.listOrders(since)
      expect(result).toHaveLength(10000); expect(result[0]!.id).toBe('bulk10000'); expect(result[9999]!.id).toBe('bulk1')
      expect(await h.database.first("SELECT credits FROM users WHERE id='bulk'")).toEqual({ credits: 0 })
      expect(Number((await h.database.first<{ n: unknown }>('SELECT COUNT(*) AS n FROM credit_ledger'))!.n)).toBe(0)
    } finally { await h.close() }
  }, 30000)
  for (const table of ['orders', 'users']) it(`${table}真实错误保原driver对象stack，不吞为空导出`, async () => {
    const h = await setup(backend, false)
    try {
      await h.database.execute(`ALTER TABLE ${table} RENAME TO unavailable_table`)
      let original: unknown, stack: string | undefined
      const capture = (error: unknown) => { original = error; stack = error instanceof Error ? error.stack : undefined }
      const d1 = h.d1 && new Proxy(h.d1, { get(target, key) {
        if (key === 'prepare') return (sql: string) => {
          const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, { get(s, k) {
            if (k === 'bind') return (...values: unknown[]) => wrap(s.bind(...values))
            if (k === 'all') return async () => { try { return await s.all() } catch (error) { capture(error); throw error } }
            const value = Reflect.get(s, k); return typeof value === 'function' ? value.bind(s) : value
          } })
          try { return wrap(target.prepare(sql)) } catch (error) { capture(error); throw error }
        }
        const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value
      } })
      const pg = h.pool && { async query(sql: string, parameters?: unknown[]) {
        try { return await h.pool!.query(sql, parameters) } catch (error) { capture(error); throw error }
      } }
      const store = d1 ? createD1AdminOrderExportQueryStore(d1) : createPostgresAdminOrderExportQueryStore(pg!)
      const error: unknown = await store.listOrders(since).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error); expect(error).toBe(original)
      expect((error as Error).stack).toBe(stack); expect(stack).toBeTruthy()
    } finally { await h.close() }
  })
})
