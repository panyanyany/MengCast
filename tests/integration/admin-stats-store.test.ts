import { describe, expect, it } from 'vitest'
import { createD1AdminStatsStore, createPostgresAdminStatsStore } from '../../src/server/platform/database/admin-stats-store'
import { createD1CreditTransactions } from '../../src/server/platform/database/d1-transactions'
import { createPostgresCreditTransactions } from '../../src/server/platform/database/postgres-transactions'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { createD1RefundStore } from '../../src/server/platform/database/d1-refund-store'
import { createPostgresRefundStore } from '../../src/server/platform/database/postgres-refund-store'
import { processPaymentEvent } from '../../src/server/orders'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const window = { since7d: '2026-10-20T00:00:00.000Z', since30d: '2026-09-27T00:00:00.000Z', now: '2026-10-27T00:00:00.000Z' }
/** 每场景独占真实数据库；付款和退款仍经统一事件入口。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  const store = h.d1 ? createD1AdminStatsStore(h.d1) : createPostgresAdminStatsStore(h.pool!)
  const transactions = h.d1 ? createD1CreditTransactions(h.d1) : createPostgresCreditTransactions(h.pool!)
  const refunds = h.d1 ? createD1RefundStore(h.d1) : createPostgresRefundStore(h.pool!)
  const payment = { store: createPaymentStore(h.d1 ? { backend: 'd1', database: h.d1 } : { backend: 'postgres', pool: h.pool! }), refunds,
    siteDomain: 'local', expectedProductId: () => null, referralCredits: async () => 0, notifyPaid: async () => {} }
  const p = (i: number) => h.d1 ? '?' : `$${i}`
  async function order(id: string, currency = 'USD', amount = 100, refund = 0, paidAt = window.since30d) {
    await h.seed({ userId: id, orderId: id, generationId: id })
    await h.database.execute(`UPDATE orders SET currency=${p(1)},amount_cents=${p(2)} WHERE id=${p(3)}`, [currency, amount, id])
    await processPaymentEvent(payment, 'mock', { kind: 'paid', eventId: `paid:${id}`, eventType: 'paid', orderId: id,
      providerOrderId: null, providerPaymentId: `payment:${id}`, paidAmount: String(amount / 100), paidCurrency: currency, paidAmountCents: amount }, '{}')
    if (refund) await processPaymentEvent(payment, 'mock', { kind: 'refunded', eventId: `refund:${id}`, eventType: 'refunded', orderId: id,
      providerPaymentId: `payment:${id}`, refundId: `refund:${id}`, refundAmountCents: refund, originalAmountCents: amount }, '{}')
    await h.database.execute(`UPDATE orders SET paid_at=${p(1)} WHERE id=${p(2)}`, [paidAt, id])
  }
  return { ...h, store, transactions, order, p }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}后台原生统计`, () => {
  it('空集数组与数值零明确，尚无USD收入单价为null', async () => {
    const h = await setup(backend)
    try {
      expect(await h.store.readStats(window)).toEqual({ users: 0, newUsers7d: 0, revenue: [], revenue30d: [], generations: [], outstandingCredits: 0,
        openMessages: 0, failedPaymentEvents: 0, openTakedowns: 0, overdueTakedowns: 0, failedEmails: 0,
        generationCost30d: { videos: 0, costCents: 0, creditsUsed: 0 }, revenuePerCreditCents: null })
    } finally { await h.close() }
  })
  it('多币种部分和全额退款、30d边界、删用户与原生账务汇总', async () => {
    const h = await setup(backend)
    try {
      await h.order('partial', 'USD', 100, 40)
      await h.order('full', 'USD', 100, 100)
      await h.order('euro', 'EUR', 200)
      await h.order('old', 'USD', 300, 0, '2026-09-26T23:59:59.999Z')
      await h.database.execute("UPDATE users SET status='deleted',created_at='2026-10-20T00:00:00.000Z' WHERE id='partial'")
      await h.database.execute("UPDATE users SET created_at='2026-10-19T23:59:59.999Z' WHERE id='full'")
      const stats = await h.store.readStats(window)
      expect(stats.users).toBe(3); expect(stats.newUsers7d).toBe(3)
      expect(stats.outstandingCredits).toBe(26)
      expect(stats.revenue.sort((a, b) => a.currency.localeCompare(b.currency))).toEqual([
        { currency: 'EUR', orders: 1, cents: 200, refunded_cents: 0 }, { currency: 'USD', orders: 2, cents: 360, refunded_cents: 140 },
      ])
      expect(stats.revenue30d.sort((a, b) => a.currency.localeCompare(b.currency))).toEqual([
        { currency: 'EUR', orders: 1, cents: 200, refunded_cents: 0 }, { currency: 'USD', orders: 1, cents: 60, refunded_cents: 140 },
      ])
      expect(stats.revenuePerCreditCents).toBe(22.5)
      for (const id of ['partial', 'full', 'euro', 'old']) {
        const balances = await h.read({ userId: id, orderId: id, generationId: id })
        expect(balances.balance).toBe(balances.ledger); expect(balances.balance).toBe(balances.grants)
      }
    } finally { await h.close() }
  })
  it('成本含失败已计费，NULL不算视频，只计成功且未退积分，completed边界独立于创建时间', async () => {
    const h = await setup(backend)
    try {
      await h.order('cost')
      const rows = [['success', 'succeeded', 0, 3, 12, window.since30d], ['failure', 'failed', 1, 2, 7, window.since30d],
        ['refunded', 'succeeded', 1, 2, 0, window.now], ['null', 'succeeded', 0, 1, null, window.now],
        ['old', 'succeeded', 0, 1, 100, '2026-09-26T23:59:59.999Z']] as const
      for (const [id, status, refunded, credits, cost, completed] of rows) {
        await h.database.execute(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,provider,status,refunded,provider_cost_cents,completed_at,created_at,updated_at)
          VALUES (${Array.from({ length: 14 }, (_, i) => h.p(i + 1)).join(',')})`,
        [id, 'cost', 'default', 'short', 5, credits, 'upload', 'mock', status, refunded, cost, completed, '2020', '2020'])
        // 实际未退消耗使用原生扣费，批次、流水和用户余额始终一致。
        if (!refunded) await h.transactions.execute({ accountIds: ['cost'], steps: [{ kind: 'ledger', entry: {
          userId: 'cost', delta: -credits, reason: 'generation', refId: id, idempotencyKey: `generation:${id}`,
        } }] })
      }
      const stats = await h.store.readStats(window)
      expect(stats.generationCost30d).toEqual({ videos: 3, costCents: 19, creditsUsed: 4 })
      expect(stats.generations.sort((a, b) => a.status.localeCompare(b.status))).toEqual([{ status: 'failed', n: 1 }, { status: 'queued', n: 1 }, { status: 'succeeded', n: 4 }])
      expect(stats.outstandingCredits).toBe(5)
    } finally { await h.close() }
  })
  it('failed/orphan始终待处理，mismatch仅未结案；举报严格逾期、失败邮件和open留言', async () => {
    const h = await setup(backend)
    try {
      await h.order('paid'); await h.order('refunded', 'USD', 100, 100)
      await h.seed({ userId: 'pending', orderId: 'pending', generationId: 'pending' })
      const events = [['failed', 'paid'], ['orphan', 'refunded'], ['mismatch', 'paid'], ['mismatch', 'refunded'], ['mismatch', 'pending'], ['mismatch', 'missing'], ['processed', 'missing']]
      for (const [i, [status, id]] of events.entries()) await h.database.execute(`INSERT INTO payment_events(id,provider,event_id,event_type,order_id,status,payload,created_at) VALUES (${h.p(1)},'mock',${h.p(2)},'paid',${h.p(3)},${h.p(4)},'{}','now')`, [`event${i}`, `event${i}`, id, status])
      for (const [id, status, due] of [['late', 'open', '2026-10-26'], ['equal', 'open', window.now], ['future', 'open', '2026-10-28'], ['closed', 'removed', '2020']])
        await h.database.execute(`INSERT INTO takedown_requests(id,reporter_name,reporter_email,content_ref,reason,status,due_at,created_at) VALUES (${h.p(1)},'name','mail','ref','other',${h.p(2)},${h.p(3)},'now')`, [id, status, due])
      for (const status of ['open', 'closed']) await h.database.execute(`INSERT INTO contact_messages(id,email,topic,message,status,created_at) VALUES (${h.p(1)},'mail','other','text',${h.p(2)},'now')`, [status, status])
      for (const status of ['failed', 'pending', 'sent']) await h.database.execute(`INSERT INTO email_outbox(id,dedupe_key,template,to_email,status,next_attempt_at,created_at) VALUES (${h.p(1)},${h.p(2)},'test','mail',${h.p(3)},'now','now')`, [status, status, status])
      expect(await h.store.readStats(window)).toMatchObject({ failedPaymentEvents: 4, openTakedowns: 3, overdueTakedowns: 1, failedEmails: 1, openMessages: 1 })
    } finally { await h.close() }
  })
  it('无paid USD或零分母为null，有积分零收入为0，空成本仍0', async () => {
    const h = await setup(backend)
    try {
      await h.order('euro', 'EUR')
      expect((await h.store.readStats(window)).revenuePerCreditCents).toBeNull()
      await h.order('zero')
      // 订单统计元数据模拟全额折扣实收；不改动任何账户或批次余额。
      await h.database.execute("UPDATE orders SET paid_amount_cents=0 WHERE id='zero'")
      expect((await h.store.readStats(window)).revenuePerCreditCents).toBe(0)
      await h.database.execute("UPDATE orders SET refunded_credits=credits WHERE id='zero'")
      expect((await h.store.readStats(window)).revenuePerCreditCents).toBeNull()
    } finally { await h.close() }
  })
  it('大整数汇总超过32位仍返回number，不改变驱动全局类型解析', async () => {
    const h = await setup(backend)
    try {
      for (const id of ['large-a', 'large-b']) {
        await h.order(id, 'USD', 2_000_000_000)
        await h.transactions.execute({ accountIds: [id], steps: [{ kind: 'ledger', entry: {
          userId: id, delta: 1_999_999_990, reason: 'admin_adjust', idempotencyKey: `fixture:large:${id}`,
        } }] })
      }
      expect(await h.store.readStats(window)).toMatchObject({ outstandingCredits: 4_000_000_000,
        revenue: [{ currency: 'USD', orders: 2, cents: 4_000_000_000, refunded_cents: 0 }], revenuePerCreditCents: 200_000_000 })
      if (h.pool) expect((await h.pool.query('SELECT COUNT(*) AS n FROM users')).rows[0].n).toBe('2')
    } finally { await h.close() }
  })
  it('真实缺列错误保留driver原对象和stack，不伪装空统计', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE users RENAME COLUMN credits TO broken_credits')
      let original: unknown, stack: string | undefined
      const capture = (error: unknown) => { original = error; stack = error instanceof Error ? error.stack : undefined }
      const d1 = h.d1 && new Proxy(h.d1, { get(target, key) {
        if (key === 'prepare') return (sql: string) => {
          const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, { get(s, k) {
            if (k === 'bind') return (...values: unknown[]) => wrap(s.bind(...values))
            if (k === 'first') return async () => { try { return await s.first() } catch (error) { capture(error); throw error } }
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
      const store = d1 ? createD1AdminStatsStore(d1) : createPostgresAdminStatsStore(pg!)
      const error = await store.readStats(window).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error); expect(error).toBe(original)
      expect((error as Error).stack).toBe(stack); expect(stack).toBeTruthy()
    } finally { await h.close() }
  })

})
