import { describe, expect, it } from 'vitest'
import { createD1AdminReportQueryStore, createPostgresAdminReportQueryStore } from '../../src/server/platform/database/admin-report-query-store'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { createD1RefundStore } from '../../src/server/platform/database/d1-refund-store'
import { createPostgresRefundStore } from '../../src/server/platform/database/postgres-refund-store'
import { processPaymentEvent } from '../../src/server/orders'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const since = '2026-10-01T00:00:00.000Z', sinceDay = '2026-10-01'
/** 实收与退款经统一事件入口，日期与归因只修改报表元数据，不直接写余额。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  const store = h.d1 ? createD1AdminReportQueryStore(h.d1) : createPostgresAdminReportQueryStore(h.pool!)
  const payment = { store: createPaymentStore(h.d1 ? { backend: 'd1', database: h.d1 } : { backend: 'postgres', pool: h.pool! }),
    refunds: h.d1 ? createD1RefundStore(h.d1) : createPostgresRefundStore(h.pool!),
    siteDomain: 'local', expectedProductId: () => null, referralCredits: async () => 0, notifyPaid: async () => {} }
  const p = (i: number) => h.d1 ? '?' : `$${i}`
  async function order(id: string, amount = 100, currency = 'USD', refund = 0, paidAt = since, source: string | null = null, keepGeneration = false) {
    await h.seed({ userId: id, orderId: id, generationId: id })
    await h.database.execute(`UPDATE users SET created_at=${p(1)},signup_source=${p(2)},signup_medium=${p(3)} WHERE id=${p(4)}`, [since, source, source ? 'first' : null, id])
    await h.database.execute(`UPDATE orders SET currency=${p(1)},amount_cents=${p(2)},source=${p(3)},medium=${p(4)},country=${p(5)},package_id=${p(6)},created_at='2020' WHERE id=${p(7)}`, [currency, amount, source, source ? 'cpc' : null, source ? 'US' : null, currency === 'EUR' ? 'euro' : 'starter', id])
    await processPaymentEvent(payment, 'mock', { kind: 'paid', eventId: `paid:${id}`, eventType: 'paid', orderId: id,
      providerOrderId: null, providerPaymentId: `payment:${id}`, paidAmount: String(amount / 100), paidCurrency: currency, paidAmountCents: amount }, '{}')
    if (refund) await processPaymentEvent(payment, 'mock', { kind: 'refunded', eventId: `refund:${id}`, eventType: 'refunded', orderId: id,
      providerPaymentId: `payment:${id}`, refundId: `refund:${id}`, refundAmountCents: refund, originalAmountCents: amount }, '{}')
    await h.database.execute(`UPDATE orders SET paid_at=${p(1)} WHERE id=${p(2)}`, [paidAt, id])
    if (!keepGeneration) await h.database.execute(`DELETE FROM generations WHERE id=${p(1)}`, [id])
    else await h.database.execute(`UPDATE generations SET created_at='2020' WHERE id=${p(1)}`, [id])
  }
  const visit = async (day: string, source: string, n: number) => h.database.execute(`INSERT INTO visit_stats(day,source,medium,country,device,visits) VALUES (${p(1)},${p(2)},'web','US','desktop',${p(3)})`, [day, source, n])
  return { ...h, store, order, visit, p }
}
/** 付款、部分/全额退款之后核对流水、批次剩余与余额缓存一致。 */
async function balances(h: Awaited<ReturnType<typeof setup>>) {
  for (const user of await h.database.query<{ id: string; credits: number }>('SELECT id,credits FROM users')) {
    const ledger = await h.database.query<{ delta: number }>(`SELECT delta FROM credit_ledger WHERE user_id=${h.p(1)}`, [user.id])
    const grants = await h.database.query<{ remaining: number }>(`SELECT remaining FROM credit_grants WHERE user_id=${h.p(1)}`, [user.id])
    expect(ledger.reduce((sum, row) => sum + Number(row.delta), 0)).toBe(user.credits)
    expect(grants.reduce((sum, row) => sum + Number(row.remaining), 0)).toBe(user.credits)
  }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}经营报表原生查询`, () => {
  it('空集保留十类形状，漏斗空SUM转零且没有虚构币种', async () => {
    const h = await setup(backend)
    try { expect(await h.store.readReport(since, sinceDay)).toEqual({ daily: [], bySource: [], byCountry: [], byProvider: [], byPackage: [], visits: 0,
      visitsBySource: [], signupsBySource: [], funnel: { signups: 0, checkout: 0, paid: 0, generated: 0 }, refunds: [] }) } finally { await h.close() }
  })
  it('实收币种/原价fallback、净额/部分全额退款、paid_at边界与所有收入维度', async () => {
    const h = await setup(backend)
    try {
      await h.order('partial', 300, 'USD', 100, since, 'ads', true)
      await h.order('full', 100, 'USD', 100, '2026-10-02', 'ads')
      await h.order('euro', 250, 'EUR')
      await h.order('legacy', 80)
      // 旧数据允许实收字段NULL；另一个订单展示币种/价格与实收不同，聚合应优先实收。
      await h.database.execute("UPDATE orders SET paid_amount_cents=NULL,paid_currency=NULL WHERE id='legacy'")
      await h.database.execute("UPDATE orders SET currency='JPY',amount_cents=999 WHERE id='euro'")
      await h.order('old', 999, 'USD', 0, '2026-09-30T23:59:59.999Z')
      await h.database.execute("UPDATE users SET created_at='2020' WHERE id='old'")
      await h.seed({ userId: 'pending', orderId: 'pending', generationId: 'pending' })
      await h.database.execute("DELETE FROM generations WHERE id='pending'")
      await h.seed({ userId: 'failed', orderId: 'failed', generationId: 'failed' })
      await h.database.execute("UPDATE orders SET status='failed' WHERE id='failed'")
      await h.database.execute("DELETE FROM generations WHERE id='failed'")
      await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('just','just@example.com','2026-10-03')")
      await h.visit(sinceDay, 'visits-only', 8); await h.visit('2026-10-02', 'ads', 3); await h.visit('2026-09-30', 'old', 999)
      const r = await h.store.readReport(since, sinceDay)
      expect(r.daily.sort((a, b) => (a.day+a.currency).localeCompare(b.day+b.currency))).toEqual([
        { day: sinceDay, currency: 'EUR', orders: 1, cents: 250 }, { day: sinceDay, currency: 'USD', orders: 2, cents: 280 },
        { day: '2026-10-02', currency: 'USD', orders: 1, cents: 0 },
      ])
      expect(r.bySource).toEqual([
        { key: 'unknown / unknown', currency: 'EUR', orders: 1, cents: 250, refunded_cents: 0 },
        { key: 'ads / cpc', currency: 'USD', orders: 2, cents: 200, refunded_cents: 200 },
        { key: 'unknown / unknown', currency: 'USD', orders: 1, cents: 80, refunded_cents: 0 },
      ])
      expect(r.byCountry).toEqual(r.bySource.map(row => ({ ...row, key: row.key === 'ads / cpc' ? 'US' : 'unknown' })))
      expect(r.byProvider).toEqual([
        { key: 'mock', currency: 'USD', orders: 3, cents: 280, refunded_cents: 200 }, { key: 'mock', currency: 'EUR', orders: 1, cents: 250, refunded_cents: 0 },
      ])
      expect(r.byPackage).toEqual(r.byProvider.map(row => ({ ...row, key: row.currency === 'EUR' ? 'euro' : 'starter' })))
      expect(r.refunds.sort((a, b) => a.currency.localeCompare(b.currency))).toEqual([
        { currency: 'EUR', gross_cents: 250, refunded_cents: 0, refunded_orders: 0, orders: 1 },
        { currency: 'USD', gross_cents: 480, refunded_cents: 200, refunded_orders: 2, orders: 3 },
      ])
      expect(r.visits).toBe(11); expect(r.visitsBySource).toEqual([{ key: 'visits-only / web', n: 8 }, { key: 'ads / web', n: 3 }])
      expect(r.signupsBySource).toEqual([{ key: 'unknown / unknown', n: 5 }, { key: 'ads / first', n: 2 }])
      expect(r.funnel).toEqual({ signups: 7, checkout: 6, paid: 4, generated: 1 })
      await balances(h)
    } finally { await h.close() }
  })
  it('注册队列EXISTS只计用户，重复订单/生成和窗口外子记录不重复、不按子记录日期过滤', async () => {
    const h = await setup(backend)
    try {
      await h.order('new', 100, 'USD', 0, '2020', null, true)
      await h.database.execute("INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,created_at,updated_at) VALUES ('extra','new','mock','starter',10,100,'USD','2020','2020')")
      await h.database.execute("INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,provider,created_at,updated_at) VALUES ('extra','new','default','short',5,10,'upload','mock','2020','2020')")
      const r = await h.store.readReport(since, sinceDay)
      expect(r.funnel).toEqual({ signups: 1, checkout: 1, paid: 1, generated: 1 }); expect(r.daily).toEqual([])
      expect((await h.store.readReport("2099' OR 1=1 --", "2099' OR 1=1 --")).funnel.signups).toBe(0)
    } finally { await h.close() }
  })
  it('来源展示各限50且按数量/收入降序，总访问和注册队列仍全量', async () => {
    const h = await setup(backend)
    try {
      for (let i = 0; i < 55; i++) {
        await h.order(`u${i}`, 100 + i, 'USD', 0, since, `s${i}`)
        await h.visit(sinceDay, `s${i}`, i + 1)
      }
      const r = await h.store.readReport(since, sinceDay)
      expect(r.bySource).toHaveLength(50); expect(r.visitsBySource).toHaveLength(50); expect(r.signupsBySource).toHaveLength(50)
      expect(r.bySource[0]!.key).toBe('s54 / cpc'); expect(r.bySource[49]!.key).toBe('s5 / cpc')
      expect(r.visitsBySource[0]).toEqual({ key: 's54 / web', n: 55 }); expect(r.visitsBySource[49]).toEqual({ key: 's5 / web', n: 6 })
      expect(r.visits).toBe(1540); expect(r.funnel.signups).toBe(55); expect(r.daily[0]!.orders).toBe(55)
      await balances(h)
    } finally { await h.close() }
  }, 30000)
  it('大额SUM局部转number，不改变PG全局count解析', async () => {
    const h = await setup(backend)
    try {
      await h.order('big1', 2000000000); await h.order('big2', 2000000000)
      await h.visit(sinceDay, 'large', 2000000000); await h.visit('2026-10-02', 'large', 2000000000)
      const r = await h.store.readReport(since, sinceDay)
      expect(r.daily[0]).toEqual({ day: sinceDay, currency: 'USD', orders: 2, cents: 4000000000 })
      for (const rows of [r.bySource, r.byCountry, r.byProvider, r.byPackage]) expect(rows[0]).toMatchObject({ orders: 2, cents: 4000000000, refunded_cents: 0 })
      expect(r.refunds[0]).toEqual({ currency: 'USD', gross_cents: 4000000000, refunded_cents: 0, refunded_orders: 0, orders: 2 })
      expect(r.visits).toBe(4000000000); expect(r.visitsBySource[0]!.n).toBe(4000000000)
      if (h.pool) expect(typeof (await h.pool.query('SELECT COUNT(*) AS n FROM users')).rows[0].n).toBe('string')
      await balances(h)
    } finally { await h.close() }
  })
  for (const table of ['orders', 'visit_stats', 'users', 'generations']) it(`${table}真实错误保留原driver对象stack`, async () => {
    const h = await setup(backend)
    try {
      await h.database.execute(`ALTER TABLE ${table} RENAME TO unavailable_table`)
      let original: unknown, stack: string | undefined
      const capture = (error: unknown) => { original = error; stack = error instanceof Error ? error.stack : undefined }
      const d1 = h.d1 && new Proxy(h.d1, { get(target, key) {
        if (key === 'prepare') return (sql: string) => {
          const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, { get(s, k) {
            if (k === 'bind') return (...values: unknown[]) => wrap(s.bind(...values))
            if (k === 'all' || k === 'first') return async () => { try { return await s[k]() } catch (error) { capture(error); throw error } }
            const value = Reflect.get(s, k); return typeof value === 'function' ? value.bind(s) : value
          } })
          try { return wrap(target.prepare(sql)) } catch (error) { capture(error); throw error }
        }
        const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value
      } })
      const pg = h.pool && { async query(sql: string, parameters?: unknown[]) {
        try { return await h.pool!.query(sql, parameters) } catch (error) { capture(error); throw error }
      } }
      const store = d1 ? createD1AdminReportQueryStore(d1) : createPostgresAdminReportQueryStore(pg!)
      const error = await store.readReport(since, sinceDay).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error); expect(error).toBe(original)
      expect((error as Error).stack).toBe(stack); expect(stack).toBeTruthy()
    } finally { await h.close() }
  })
})
