import { describe, expect, it } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { planSubscriptionRenewal } from '../../src/server/order-subscription-renewal-policy'
import { SubscriptionRenewalConflictError, type PaymentCommit } from '../../src/server/payments/fulfillment-store'
import type { PaidEvent } from '../../src/server/payments/types'

const seed = { userId: 'buyer', orderId: 'original', generationId: 'generation' }
const now = '2026-10-27T00:00:00.000Z'
const event: PaidEvent = { kind: 'paid', eventId: 'renewal', eventType: 'paid', orderId: 'original', providerOrderId: 'remote', providerPaymentId: 'payment', paidAmount: '1.00', paidAmountCents: 100, paidCurrency: 'USD' }
/** 真实订阅种子与共用政策规划；测试不复制金额和周期算法。 */
async function setup() {
  const h = await createBusinessHarness('d1')
  await h.seed(seed)
  await h.database.execute("UPDATE orders SET source='search',campaign='launch' WHERE id='original'")
  await h.database.execute(`INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,credits_per_month,amount_cents,currency,status,current_order_id,current_period_start,current_period_end,grants_done,created_at,updated_at)
    VALUES ('sub','buyer','mock','remote','starter','month',10,100,'USD','active','original','2026-09-27','2026-10-27',1,?,?)`, [now, now])
  const store = createPaymentStore({ backend: 'd1', database: h.d1! })
  const expected = (await store.findSubscription('mock', 'remote'))!
  const plan = await planSubscriptionRenewal('mock', event, { providerSubscriptionId: 'remote' }, expected, now, null)
  const command: Extract<PaymentCommit, { kind: 'renewal' }> = { kind: 'renewal', accountIds: ['buyer'], renewal: plan.command,
    event: { provider: 'mock', eventId: 'renewal', eventType: 'paid', orderId: plan.command.order.id, status: 'processed', error: null, payload: '{}', now } }
  return { ...h, store, command }
}
describe('D1 原子续费', () => {
  it('订单、归因、有效期、订阅、账务与事件同时提交', async () => {
    const h = await setup()
    try {
      const result = await h.store.commit(h.command)
      expect(await h.store.findPaidOrder('mock', 'payment')).toMatchObject({ source: 'search', campaign: 'launch', subscription_id: 'sub', credits: 10 })
      expect(result).toEqual({ orderChanges: 1, eventChanges: 1 })
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
      expect(await h.store.findSubscription('mock', 'remote')).toMatchObject(h.command.renewal!.subscription)
      expect(await h.database.first('SELECT expires_at FROM credit_grants')).toEqual({ expires_at: h.command.renewal!.ledger.expiresAt })
    } finally { await h.close() }
  })
  it('待处理金额异常不发积分、不推进；正确通知恢复同一派生订单', async () => {
    const h = await setup()
    try {
      h.command.renewal!.order.status = 'pending'
      h.command.renewal!.order.event = { ...event, paidAmount: '0.01', paidAmountCents: 1 }
      h.command.event.status = 'mismatch'
      await h.store.commit(h.command)
      expect(await h.store.findPaidOrder('mock', 'payment')).toBeNull()
      expect(await h.store.findSubscription('mock', 'remote')).toEqual(h.command.renewal!.expected)
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0 })
      h.command.renewal!.order.status = 'paid'; h.command.renewal!.order.event = event
      h.command.event.eventId = 'corrected'; h.command.event.status = 'processed'
      await h.store.commit(h.command)
      expect(await h.store.findPaidOrder('mock', 'payment')).toMatchObject({ id: h.command.renewal!.order.id, paid_amount_cents: 100 })
      expect(await h.database.query('SELECT id FROM orders')).toHaveLength(2)
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
      h.command.event.eventId = 'replay'
      await expect(h.store.commit(h.command)).rejects.toBeInstanceOf(SubscriptionRenewalConflictError)
      expect(await h.store.seen('mock', 'replay')).toBeNull()
    } finally { await h.close() }
  })
  it.each(["amount_cents=101", "current_period_end='2027-01-01'", "status='canceled'", "provider_customer_id='changed'", "credits_per_month=11"])(
    '真实 batch 前快照竞争 %s', async (patch) => {
      const h = await setup()
      try {
        const batch = h.d1!.batch.bind(h.d1!)
        h.d1!.batch = async (statements) => {
          await h.database.execute(`UPDATE subscriptions SET ${patch} WHERE id='sub'`)
          return batch(statements)
        }
        await expect(h.store.commit(h.command)).rejects.toBeInstanceOf(SubscriptionRenewalConflictError)
        expect(await h.store.seen('mock', 'renewal')).toBeNull()
        expect(await h.store.findPaidOrder('mock', 'payment')).toBeNull()
        expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0 })
      } finally { await h.close() }
    })
  it.each(['sourceOwner', 'derivedOrder', 'newPeriod'])(
    '同批重验归属和并发账期 %s', async (race) => {
      const h = await setup()
      try {
        await h.seed({ userId: 'other', orderId: 'other-order', generationId: 'other-generation' })
        const batch = h.d1!.batch.bind(h.d1!)
        h.d1!.batch = async (statements) => {
          if (race === 'sourceOwner') await h.database.execute("UPDATE orders SET user_id='other' WHERE id='original'")
          if (race === 'derivedOrder') await h.database.execute(`INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,created_at,updated_at) VALUES (?,'other','mock','starter',10,100,'USD',?,?)`, [h.command.renewal!.order.id, now, now])
          if (race === 'newPeriod') await h.database.execute("UPDATE subscriptions SET current_order_id='other-order',current_period_end='2027-02-01',grants_done=2 WHERE id='sub'")
          return batch(statements)
        }
        await expect(h.store.commit(h.command)).rejects.toBeInstanceOf(SubscriptionRenewalConflictError)
        expect(await h.store.seen('mock', 'renewal')).toBeNull()
        expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0 })
        if (race === 'newPeriod') expect(await h.store.findSubscription('mock', 'remote')).toMatchObject({ current_order_id: 'other-order', current_period_end: '2027-02-01', grants_done: 2 })
      } finally { await h.close() }
    })
  it('订阅尾写未知 CHECK 原错误上抛，先前订单、积分和事件全回滚', async () => {
    const h = await setup()
    try {
      await h.database.execute("CREATE TRIGGER renewal_tail_failure BEFORE UPDATE ON subscriptions BEGIN SELECT RAISE(ABORT,'CHECK constraint failed: renewal_tail_failure'); END")
      await expect(h.store.commit(h.command)).rejects.toThrow('renewal_tail_failure')
      expect(await h.store.findPaidOrder('mock', 'payment')).toBeNull()
      expect(await h.store.seen('mock', 'renewal')).toBeNull()
      expect(await h.store.findSubscription('mock', 'remote')).toEqual(h.command.renewal!.expected)
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0 })
    } finally { await h.close() }
  })
  it.each(['account', 'ledger', 'order', 'provider', 'remote', 'attribution', 'subscriptionOwner'])(
    '拒绝伪造付款身份 %s', async (field) => {
      const h = await setup()
      try {
        const r = h.command.renewal!
        if (field === 'account') h.command.accountIds = []
        if (field === 'ledger') r.ledger.refId = 'wrong'
        if (field === 'order') r.order.id = 'wrong'
        if (field === 'provider') h.command.event.provider = 'stripe'
        if (field === 'remote') r.order.event = { ...event, subscription: { providerSubscriptionId: 'wrong' } }
        if (field === 'subscriptionOwner') r.expected.user_id = 'wrong'
        if (field === 'attribution') {
          await h.seed({ userId: 'other', orderId: 'other-order', generationId: 'other-generation' })
          await h.database.execute("UPDATE orders SET user_id='other' WHERE id='original'")
        }
        await expect(h.store.commit(h.command)).rejects.toThrow()
        expect(await h.store.seen('mock', 'renewal')).toBeNull()
        expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0 })
      } finally { await h.close() }
    })

  it('历史订阅无来源订单仍可续费，归因为空', async () => {
    const h = await setup()
    try {
      await h.database.execute("UPDATE subscriptions SET current_order_id=NULL WHERE id='sub'")
      h.command.renewal!.expected.current_order_id = null
      await h.store.commit(h.command)
      expect(await h.store.findPaidOrder('mock', 'payment')).toMatchObject({ source: null, campaign: null })
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
    } finally { await h.close() }
  })
  it('已有事件的原生唯一冲突不能提交续费订单或积分', async () => {
    const h = await setup()
    try {
      await h.store.commit({ kind: 'event', accountIds: [], event: h.command.event })
      await expect(h.store.commit(h.command)).rejects.toThrow('UNIQUE constraint failed: payment_events.provider, payment_events.event_id')
      expect(await h.store.findPaidOrder('mock', 'payment')).toBeNull()
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0 })
    } finally { await h.close() }
  })

})
