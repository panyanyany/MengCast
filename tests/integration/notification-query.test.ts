import { describe, expect, it } from 'vitest'
import { createD1NotificationQueryStore, createPostgresNotificationQueryStore } from '../../src/server/platform/database/notification-query-store'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { createD1RefundStore } from '../../src/server/platform/database/d1-refund-store'
import { createPostgresRefundStore } from '../../src/server/platform/database/postgres-refund-store'
import { processPaymentEvent } from '../../src/server/orders'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

/** 待付种子经真实支付入口入账，余额、批次和流水保持一致。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  const store = h.d1 ? createD1NotificationQueryStore(h.d1) : createPostgresNotificationQueryStore(h.pool!)
  const marker = h.d1 ? '?' : '$1'
  await h.seed({ userId: 'owner', orderId: 'paid', generationId: 'generation' })
  await h.seed({ userId: 'other', orderId: 'pending', generationId: 'other-generation' })
  const payment = { store: createPaymentStore(h.d1 ? { backend: 'd1' as const, database: h.d1 } : { backend: 'postgres' as const, pool: h.pool! }),
    refunds: h.d1 ? createD1RefundStore(h.d1) : createPostgresRefundStore(h.pool!), siteDomain: 'local', expectedProductId: () => null,
    referralCredits: async () => 0, notifyPaid: async () => {} }
  await processPaymentEvent(payment, 'mock', { kind: 'paid', eventId: 'payment-event', eventType: 'paid', orderId: 'paid',
    providerOrderId: null, providerPaymentId: 'payment', paidAmount: '1.00', paidCurrency: 'USD', paidAmountCents: 100 }, '{}')
  return { ...h, store, marker }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}通知原生普通查询`, () => {
  it('生成原行完整保留NULL、数字和排障字段，不在查询层判断通知资格', async () => {
    const h = await setup(backend)
    try {
      for (const status of ['queued', 'processing', 'succeeded', 'failed']) {
        await h.database.execute(`UPDATE generations SET status=${h.marker},error_code='enqueue_failed',provider_meta='{"raw":true}' WHERE id='generation'`, [status])
        const original = await h.database.first('SELECT * FROM generations WHERE id=\'generation\'')
        expect(await h.store.generationById('generation')).toEqual(original)
        expect(await h.store.generationById('generation')).toMatchObject({ user_id: 'owner', status, credits_cost: 10, duration_seconds: 5, refunded: 0, output_r2_key: null })
      }
      expect(await h.store.generationById('other-generation')).toMatchObject({ user_id: 'other' })
      expect(await h.store.generationById('missing')).toBeNull()
      expect(await h.store.generationById("generation' OR 1=1 --")).toBeNull()
    } finally { await h.close() }
  })
  it('订单只paid且保持原金额、数值、NULL和用户隔离，不隐式关联收件人', async () => {
    const h = await setup(backend)
    try {
      expect(await h.store.paidOrderById('paid')).toEqual(await h.database.first("SELECT * FROM orders WHERE id='paid'"))
      expect(await h.store.paidOrderById('paid')).toMatchObject({ user_id: 'owner', credits: 10, amount_cents: 100, paid_amount_cents: 100, paid_currency: 'USD', refunded_amount_cents: 0, subscription_id: null })
      const balance = await h.read({ userId: 'owner', orderId: 'paid', generationId: 'generation' })
      expect(balance.balance).toBe(10); expect(balance.balance).toBe(balance.ledger); expect(balance.balance).toBe(balance.grants)
      for (const status of ['pending', 'failed', 'canceled', 'refunded']) {
        await h.database.execute(`UPDATE orders SET status=${h.marker} WHERE id='pending'`, [status])
        expect(await h.store.paidOrderById('pending')).toBeNull()
      }
      await h.database.execute("UPDATE users SET status='deleted' WHERE id='owner'")
      expect(await h.store.paidOrderById('paid')).toMatchObject({ id: 'paid', user_id: 'owner' })
      expect(await h.store.paidOrderById('missing')).toBeNull()
      expect(await h.store.paidOrderById("paid' OR 1=1 --")).toBeNull()
    } finally { await h.close() }
  })
  it('收件人只active且固定三个字段，保留locale NULL；状态变化下一普通读可见', async () => {
    const h = await setup(backend)
    try {
      expect(await h.store.activeRecipient('owner')).toEqual({ id: 'owner', email: 'owner@example.com', locale: null })
      await h.database.execute("UPDATE users SET locale='zh' WHERE id='other'")
      expect(await h.store.activeRecipient('other')).toEqual({ id: 'other', email: 'other@example.com', locale: 'zh' })
      for (const status of ['banned', 'deleted']) {
        await h.database.execute(`UPDATE users SET status=${h.marker} WHERE id='owner'`, [status])
        expect(await h.store.activeRecipient('owner')).toBeNull()
      }
      await h.database.execute("UPDATE users SET status='active' WHERE id='owner'")
      expect(await h.store.activeRecipient('owner')).toMatchObject({ id: 'owner' })
      expect(await h.store.activeRecipient('missing')).toBeNull()
      expect(await h.store.activeRecipient("owner' OR 1=1 --")).toBeNull()
    } finally { await h.close() }
  })
  for (const [method, table] of [['generationById', 'generations'], ['paidOrderById', 'orders'], ['activeRecipient', 'users']] as const)
    it(`${method}真实driver故障保留原对象和stack，不降级为不存在`, async () => {
      const h = await setup(backend)
      try {
        await h.database.execute(`ALTER TABLE ${table} RENAME TO unavailable_${table}`)
        let original: unknown, stack: string | undefined
        const capture = (error: unknown) => { original = error; stack = error instanceof Error ? error.stack : undefined }
        const d1 = h.d1 && new Proxy(h.d1, { get(target, key) {
          if (key === 'prepare') return (sql: string) => {
            const wrap = (s: D1PreparedStatement): D1PreparedStatement => new Proxy(s, { get(statement, k) {
              if (k === 'bind') return (...values: unknown[]) => wrap(statement.bind(...values))
              if (k === 'first') return async () => { try { return await statement.first() } catch (error) { capture(error); throw error } }
              const value = Reflect.get(statement, k); return typeof value === 'function' ? value.bind(statement) : value
            } })
            try { return wrap(target.prepare(sql)) } catch (error) { capture(error); throw error }
          }
          const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value
        } })
        const pg = h.pool && { async query(sql: string, values?: unknown[]) {
          try { return await h.pool!.query(sql, values) } catch (error) { capture(error); throw error }
        } }
        const store = d1 ? createD1NotificationQueryStore(d1) : createPostgresNotificationQueryStore(pg!)
        const error = await store[method]('owner').catch((error: unknown) => error)
        expect(error).toBeInstanceOf(Error); expect(error).toBe(original)
        expect((error as Error).stack).toBe(stack); expect(stack).toBeTruthy()
      } finally { await h.close() }
    })
})
