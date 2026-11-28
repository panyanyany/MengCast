import { describe, expect, it } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { processSubscriptionStart } from '../../src/server/order-subscription-start'
import { planSubscriptionRenewal } from '../../src/server/order-subscription-renewal-policy'
import type { PaidEvent } from '../../src/server/payments/types'

const seed = { userId: 'buyer', orderId: 'order', generationId: 'generation' }
const event: PaidEvent = { kind: 'paid', eventId: 'paid', eventType: 'paid', orderId: 'order', providerOrderId: 'session', providerPaymentId: 'payment', paidAmount: '1', paidCurrency: 'USD', paidAmountCents: 100 }
for (const backend of ['d1', 'postgres'] as const) describe(`历史订阅入账证明 ${backend}`, () => {
  /** 通过真实首付入口建立完整流水和批次，再改变当前订阅或故意破坏历史证据。 */
  async function setup() {
    const h = await createBusinessHarness(backend)
    await h.seed(seed)
    await h.database.execute("UPDATE orders SET package_id='monthly'")
    const store = createPaymentStore(h.d1 ? { backend: 'd1', database: h.d1 } : { backend: 'postgres', pool: h.pool! })
    const result = await processSubscriptionStart({ store, siteDomain: 'local.example', expectedProductId: () => 'product',
      referralCredits: async () => 0, notifyPaid: async () => {}, renew: async () => { throw new Error('Unexpected renewal') } },
    'mock', event, { providerSubscriptionId: 'remote', periodStart: '2026-10-27T00:00:00.000Z' }, '{}')
    expect(result.status).toBe('processed')
    const order = (await store.findPaidOrder('mock', 'payment'))!
    return { ...h, store, order }
  }
  it('换套餐后仍能证明历史首付，不依赖当前月积分和价格', async () => {
    const h = await setup()
    try {
      await h.database.execute("UPDATE subscriptions SET credits_per_month=30,amount_cents=300,plan_id='changed'")
      expect(await h.store.hasSubscriptionPurchase(h.order, 'remote')).toBe(true)
    } finally { await h.close() }
  })
  it('年付累计增加、积分耗尽或退款后仍保留原始入账证明', async () => {
    const h = await setup()
    try {
      await h.database.execute("UPDATE orders SET credits=120,status='refunded'")
      await h.database.execute("UPDATE credit_grants SET remaining=0")
      expect(await h.store.hasSubscriptionPurchase(h.order)).toBe(true)
      expect(await h.store.hasSubscriptionPurchase(h.order, 'another-remote')).toBe(false)
      expect(await h.store.hasSubscriptionPurchase({ ...h.order, user_id: 'other' })).toBe(false)
    } finally { await h.close() }
  })
  it.each([
    "DELETE FROM credit_grants",
    "UPDATE credit_grants SET amount=11",
    "UPDATE credit_grants SET ref_id='another-order'",
    "UPDATE credit_grants SET source='purchase'",
    "UPDATE credit_grants SET created_at='2026-10-28T00:00:00.000Z'",
  ])('原始批次缺失或身份损坏时拒绝证明：%s', async (patch) => {
    const h = await setup()
    try {
      await h.database.execute(patch)
      expect(await h.store.hasSubscriptionPurchase(h.order)).toBe(false)
    } finally { await h.close() }
  })

  it.each([
    "UPDATE credit_ledger SET user_id='other'",
    "UPDATE credit_ledger SET reason='purchase'",
    "UPDATE credit_ledger SET ref_id='another-order'",
    "UPDATE credit_ledger SET delta=0",
    "UPDATE credit_ledger SET delta=-10",
    "UPDATE credit_ledger SET delta=11",
    "UPDATE credit_ledger SET idempotency_key='another-key'",
    "UPDATE credit_grants SET user_id='other'",
    "UPDATE subscriptions SET user_id='other'",
    "UPDATE subscriptions SET provider='stripe'",
    "UPDATE orders SET credits=9",
  ])('账户、流水或订阅归属损坏不能伪装重放：%s', async (patch) => {
    const h = await setup()
    try {
      await h.seed({ userId: 'other', orderId: 'other-order', generationId: 'other-generation' })
      await h.database.execute(patch)
      expect(await h.store.hasSubscriptionPurchase(h.order)).toBe(false)
    } finally { await h.close() }
  })

  it('续费也以当期原始批次证明，后续换套餐不影响已完成付款', async () => {
    const h = await setup()
    try {
      const sub = (await h.store.findSubscription('mock', 'remote'))!
      const paid = { ...event, eventId: 'renewal', providerPaymentId: 'renewal-payment' }
      const now = '2026-11-27T00:00:00.000Z'
      const plan = await planSubscriptionRenewal('mock', paid, { providerSubscriptionId: 'remote' }, sub, now, null)
      await h.store.commit({ kind: 'renewal', accountIds: ['buyer'], renewal: plan.command,
        event: { provider: 'mock', eventId: 'renewal', eventType: 'paid', orderId: plan.command.order.id,
          status: 'processed', error: null, payload: '{}', now } })
      const order = (await h.store.findPaidOrder('mock', 'renewal-payment'))!
      await h.database.execute('UPDATE subscriptions SET credits_per_month=30,amount_cents=300')
      expect(await h.store.hasSubscriptionPurchase(order, 'remote')).toBe(true)
    } finally { await h.close() }
  })

})
