import { describe, expect, it } from 'vitest'
import { createD1AdminGenerationQueryStore, createPostgresAdminGenerationQueryStore } from '../../src/server/platform/database/admin-generation-query-store'
import { createD1CreditTransactions } from '../../src/server/platform/database/d1-transactions'
import { createPostgresCreditTransactions } from '../../src/server/platform/database/postgres-transactions'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { createD1RefundStore } from '../../src/server/platform/database/d1-refund-store'
import { createPostgresRefundStore } from '../../src/server/platform/database/postgres-refund-store'
import { processPaymentEvent } from '../../src/server/orders'
import type { AdminGenerationFilter } from '../../src/server/admin-generation-query-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const page = { limit: 50, offset: 0 }
/** 真正数据库和账务种子；后台查询跨用户且不套用本人权限过滤。 */
async function setup(backend: BusinessBackend, seeded = true) {
  const h = await createBusinessHarness(backend)
  const p = (i: number) => h.d1 ? '?' : `$${i}`
  const store = h.d1 ? createD1AdminGenerationQueryStore(h.d1) : createPostgresAdminGenerationQueryStore(h.pool!)
  const transactions = h.d1 ? createD1CreditTransactions(h.d1) : createPostgresCreditTransactions(h.pool!)
  if (seeded) for (const [id, status, email, created, output] of [
    ['alpha', 'succeeded', 'Alpha@Example.com', '2026-01-01', 'output/alpha.mp4'],
    ['beta', 'queued', 'beta@example.com', '2026-01-03', null], ['gamma', 'failed', 'gamma@example.com', '2026-01-02', null],
  ] as const) {
    await h.seed({ userId: id, orderId: id, generationId: id })
    await h.database.execute(`UPDATE users SET email=${p(1)} WHERE id=${p(2)}`, [email, id])
    await h.database.execute(`UPDATE generations SET status=${p(1)},created_at=${p(2)},provider_request_id=${p(3)},output_r2_key=${p(4)},provider_meta=${p(5)} WHERE id=${p(6)}`,
      [status, created, `request-${id}`, output, '{"debug":"internal"}', id])
    if (status === 'succeeded') await transactions.execute({ accountIds: [id], steps: [
      { kind: 'ledger', entry: { userId: id, delta: 10, reason: 'admin_adjust', idempotencyKey: `fixture:grant:${id}` } },
      { kind: 'ledger', entry: { userId: id, delta: -10, reason: 'generation', refId: id, idempotencyKey: `generation:${id}` } },
    ] })
  }
  const refunds = h.d1 ? createD1RefundStore(h.d1) : createPostgresRefundStore(h.pool!)
  const payment = { store: createPaymentStore(h.d1 ? { backend: 'd1', database: h.d1 } : { backend: 'postgres', pool: h.pool! }), refunds,
    siteDomain: 'local', expectedProductId: () => null, referralCredits: async () => 0, notifyPaid: async () => {} }
  async function paid(id: string, currency: string, amount: number, refund = 0) {
    await h.seed({ userId: id, orderId: id, generationId: id })
    await h.database.execute(`UPDATE orders SET currency=${p(1)},amount_cents=${p(2)} WHERE id=${p(3)}`, [currency, amount, id])
    await processPaymentEvent(payment, 'mock', { kind: 'paid', eventId: `paid:${id}`, eventType: 'paid', orderId: id,
      providerOrderId: null, providerPaymentId: `payment:${id}`, paidAmount: String(amount / 100), paidCurrency: currency, paidAmountCents: amount }, '{}')
    if (refund) await processPaymentEvent(payment, 'mock', { kind: 'refunded', eventId: `refund:${id}`, eventType: 'refunded', orderId: id,
      providerPaymentId: `payment:${id}`, refundId: `refund:${id}`, refundAmountCents: refund, originalAmountCents: amount }, '{}')
  }
  return { ...h, store, paid, ids: async (filter: Partial<AdminGenerationFilter> = {}) => (await store.list({ ...page, ...filter })).generations.map(row => row.id) }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}后台任务原生查询`, () => {
  it('跨用户created倒序，原g.*和email完整保留排障字段', async () => {
    const h = await setup(backend)
    try {
      expect(await h.ids()).toEqual(['beta', 'gamma', 'alpha'])
      const result = await h.store.list(page)
      const original = await h.database.query("SELECT g.*,u.email AS user_email FROM generations g JOIN users u ON u.id=g.user_id ORDER BY g.created_at DESC")
      expect(result.generations).toEqual(original)
      expect(result.generations[2]).toMatchObject({ provider_meta: '{"debug":"internal"}', provider_request_id: 'request-alpha', user_email: 'Alpha@Example.com' })
    } finally { await h.close() }
  })
  it('状态、trim大小写邮箱、精确id/请求号组合与分页', async () => {
    const h = await setup(backend)
    try {
      expect(await h.ids({ q: '  ALPHA@EXAMPLE  ' })).toEqual(['alpha'])
      expect(await h.ids({ q: 'request-beta' })).toEqual(['beta'])
      expect(await h.ids({ q: 'beta', status: 'queued' })).toEqual(['beta'])
      expect(await h.ids({ q: 'beta', status: 'failed' })).toEqual([])
      expect(await h.ids({ q: 'request' })).toEqual([])
      expect(await h.ids({ q: 'REQUEST-beta' })).toEqual([])
      expect(await h.ids({ q: '  ', limit: 1, offset: 1 })).toEqual(['gamma'])
      expect(await h.ids({ limit: 1, offset: 3 })).toEqual([])
    } finally { await h.close() }
  })
  it('绑定注入不扩展查询，沿用LIKE的%/_通配符', async () => {
    const h = await setup(backend)
    try {
      expect(await h.ids({ q: "' OR 1=1 --" })).toEqual([])
      expect(await h.ids({ status: "queued' OR 1=1 --" })).toEqual([])
      expect(await h.ids({ q: '%@example.com' })).toEqual(['beta', 'gamma', 'alpha'])
      expect(await h.ids({ q: 'bet_@example.com' })).toEqual(['beta'])
      expect(await h.ids()).toHaveLength(3)
    } finally { await h.close() }
  })
  it('缺失和NULL输出key为null，保留soft removed元数据原查询行为，删除后不存在', async () => {
    const h = await setup(backend)
    try {
      expect(await h.store.findOutputKey('missing')).toBeNull(); expect(await h.store.findOutputKey('beta')).toBeNull()
      expect(await h.store.findOutputKey("alpha' OR 1=1 --")).toBeNull()
      await h.database.execute("UPDATE generations SET removed_at='2026',expired_at='2026' WHERE id='alpha'")
      await h.database.execute("UPDATE users SET status='deleted' WHERE id='alpha'")
      expect(await h.store.findOutputKey('alpha')).toBe('output/alpha.mp4')
      expect(await h.ids({ q: 'alpha' })).toEqual(['alpha'])
      await h.database.execute("DELETE FROM generations WHERE id='alpha'")
      expect(await h.store.findOutputKey('alpha')).toBeNull()
    } finally { await h.close() }
  })
  it('USD单价只paid且扣部分退款，全额退款与其他币种不参与；空分母为null', async () => {
    const h = await setup(backend, false)
    try {
      expect(await h.store.list(page)).toEqual({ generations: [], revenuePerCreditCents: null })
      await h.paid('eur', 'EUR', 500)
      expect((await h.store.list(page)).revenuePerCreditCents).toBeNull()
      await h.paid('partial', 'USD', 100, 40); await h.paid('full', 'USD', 100, 100); await h.paid('usd', 'USD', 300)
      expect((await h.store.list(page)).revenuePerCreditCents).toBe(22.5)
      for (const id of ['partial', 'full', 'usd']) {
        const row = await h.read({ userId: id, orderId: id, generationId: id })
        expect(row.balance).toBe(row.grants); expect(row.balance).toBe(row.ledger)
      }
      // 只调整订单实收/退款统计元数据，不绕过任何账务余额写入。
      await h.database.execute("UPDATE orders SET paid_amount_cents=refunded_amount_cents WHERE status='paid'")
      expect((await h.store.list(page)).revenuePerCreditCents).toBe(0)
      await h.database.execute("UPDATE orders SET refunded_credits=credits WHERE status='paid'")
      expect((await h.store.list(page)).revenuePerCreditCents).toBeNull()
      if (h.pool) expect(typeof (await h.pool.query('SELECT SUM(credits) AS n FROM orders')).rows[0].n).toBe('string')
    } finally { await h.close() }
  })
  for (const operation of ['list', 'key']) it(`${operation}真实查询失败保留driver原对象与stack`, async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE generations RENAME TO unavailable_generations')
      let original: unknown, stack: string | undefined
      const capture = (error: unknown) => { original = error; stack = error instanceof Error ? error.stack : undefined }
      const d1 = h.d1 && new Proxy(h.d1, { get(target, key) {
        if (key === 'prepare') return (sql: string) => {
          const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, { get(s, k) {
            if (k === 'bind') return (...values: unknown[]) => wrap(s.bind(...values))
            if (k === 'all') return async () => { try { return await s.all() } catch (error) { capture(error); throw error } }
            if (k === 'first') return async () => { try { return await s.first() } catch (error) { capture(error); throw error } }
            const value = Reflect.get(s, k); return typeof value === 'function' ? value.bind(s) : value
          } })
          try { return wrap(target.prepare(sql)) } catch (error) { capture(error); throw error }
        }
        const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value
      } })
      const pg = h.pool && { async query(sql: string, parameters?: unknown[]) {
        try { return await h.pool!.query(sql, parameters) } catch (error) { capture(error); throw error }
      } }
      const store = d1 ? createD1AdminGenerationQueryStore(d1) : createPostgresAdminGenerationQueryStore(pg!)
      const error = await (operation === 'list' ? store.list(page) : store.findOutputKey('alpha')).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error); expect(error).toBe(original)
      expect((error as Error).stack).toBe(stack); expect(stack).toBeTruthy()
    } finally { await h.close() }
  })

})
