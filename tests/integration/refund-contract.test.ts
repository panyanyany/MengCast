import { describe, expect, it, vi } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { createD1RefundStore } from '../../src/server/platform/database/d1-refund-store'
import { createPostgresRefundStore } from '../../src/server/platform/database/postgres-refund-store'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { processOneTimePayment } from '../../src/server/order-payment'
import { processOrderRefund } from '../../src/server/order-refund'
import type { PaymentEvent } from '../../src/server/payments/types'
const seed = { userId: 'buyer', orderId: 'order', generationId: 'generation' }
const event: Extract<PaymentEvent, { kind: 'refunded' }> = { kind: 'refunded', eventId: 'refund-event', eventType: 'refunded', orderId: 'order', providerPaymentId: 'payment', refundId: 'refund', refundAmountCents: 40, originalAmountCents: 100 }
for (const backend of ['d1', 'postgres'] as const) describe(`公共退款 ${backend}`, () => {
  /** 两种真实适配使用同一入口与断言，独占数据库。 */
  async function setup() {
    const h = await createBusinessHarness(backend)
    await h.seed(seed)
    const eventStore = createPaymentStore(h.d1 ? { backend: 'd1', database: h.d1 } : { backend: 'postgres', pool: h.pool! })
    const refunds = h.d1 ? createD1RefundStore(h.d1) : createPostgresRefundStore(h.pool!)
    return { ...h, deps: { refunds, eventStore },
      pay: () => processOneTimePayment({ store: eventStore, siteDomain: 'local', expectedProductId: () => null, referralCredits: async () => 0, notifyPaid: async () => {} }, 'mock', { kind: 'paid', eventId: 'paid', eventType: 'paid', orderId: 'order', providerOrderId: null, providerPaymentId: 'payment', paidAmount: '1', paidCurrency: 'USD', paidAmountCents: 100 }, '{}'),
      refund: (patch: Partial<typeof event> = {}) => processOrderRefund({ refunds, eventStore }, 'mock', { ...event, ...patch }, '{}') }
  }
  it('相同及不同事件共用退款键，并发不重复回收且都记录事件', async () => {
    const h = await setup()
    try {
      await h.pay()
      const results = await Promise.all([h.refund(), h.refund(), h.refund({ eventId: 'other' })])
      expect(results.filter((r) => r.status === 'processed')).toHaveLength(1)
      expect(await h.read(seed)).toMatchObject({ balance: 6, ledger: 6, grants: 6, order: 'paid' })
      expect(await h.deps.refunds.seen('mock', 'other')).toBe('processed')
      await h.refund({ eventId: 'full', refundId: 'full', refundAmountCents: 1000 })
      expect(await h.read(seed)).toMatchObject({ balance: 0, order: 'refunded' })
      expect(await h.database.first<{ refunded_amount_cents: number }>('SELECT refunded_amount_cents FROM orders')).toMatchObject({ refunded_amount_cents: 100 })
    } finally { await h.close() }
  })
  it('退款先到记失败，付款后同事件可重试', async () => {
    const h = await setup()
    try {
      await expect(h.refund()).rejects.toThrow('refund before payment')
      expect(await h.deps.refunds.seen('mock', event.eventId)).toBe('failed')
      await h.pay()
      expect(await h.refund()).toMatchObject({ status: 'processed' })
      expect(await h.deps.refunds.seen('mock', event.eventId)).toBe('processed')
    } finally { await h.close() }
  })
  it('缺失订单忽略并记录事件，支付号定位优先于错误的初始订单号', async () => {
    const h = await setup()
    try {
      expect(await h.refund({ orderId: 'missing', providerPaymentId: null })).toMatchObject({ status: 'ignored' })
      expect(await h.deps.refunds.seen('mock', event.eventId)).toBe('ignored')
      await h.pay()
      expect(await h.refund({ eventId: 'renewal', orderId: 'initial' })).toMatchObject({ status: 'processed', orderId: 'order' })
      expect(await h.database.first<{ order_id: string }>("SELECT order_id FROM payment_events WHERE event_id='renewal'")).toMatchObject({ order_id: 'order' })
    } finally { await h.close() }
  })
  it('未入账不符订单退款只结案', async () => {
    const h = await setup()
    try {
      await h.deps.eventStore.commit({ kind: 'event', accountIds: [], event: { provider: 'mock', eventId: 'mismatch', eventType: 'paid', orderId: 'order', status: 'mismatch', error: 'amount', payload: '{}', now: new Date().toISOString() } })
      expect(await h.refund()).toMatchObject({ status: 'processed', note: 'refund of unfulfilled mismatch payment' })
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, order: 'refunded' })
      expect(await h.deps.refunds.seen('mock', event.eventId)).toBe('processed')
    } finally { await h.close() }
  })
  it('未知约束保留原异常和堆栈，诊断失败不覆盖且不改写成功事件', async () => {
    const h = await setup()
    try {
      await h.pay()
      const failure = new Error('CHECK constraint failed: unrelated')
      const original = failure.stack
      vi.spyOn(h.deps.refunds, 'refund').mockRejectedValue(failure)
      await expect(h.refund()).rejects.toBe(failure)
      expect(failure.stack).toBe(original)
      expect(await h.deps.refunds.seen('mock', event.eventId)).toBe('failed')
      vi.spyOn(h.deps.refunds, 'recordFailure').mockRejectedValue(new Error('diagnostic unavailable'))
      await expect(h.refund()).rejects.toBe(failure)
      await h.deps.eventStore.commit({ kind: 'event', accountIds: [], event: { provider: 'mock', eventId: 'success', eventType: 'refunded', orderId: 'order', status: 'processed', error: null, payload: '{}', now: new Date().toISOString() } })
      expect(await h.refund({ eventId: 'success' })).toMatchObject({ status: 'duplicate' })
      expect(await h.deps.refunds.seen('mock', 'success')).toBe('processed')
    } finally { await h.close() }
  })
})
