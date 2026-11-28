import { describe, expect, it } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { SubscriptionActivationConflictError, type PaymentCommit } from '../../src/server/payments/fulfillment-store'
import type { PaidEvent } from '../../src/server/payments/types'

const seed = { userId: 'buyer', orderId: 'order', generationId: 'generation' }
const now = '2026-10-27T00:00:00.000Z'
const end = '2026-11-27T00:00:00.000Z'
const event: PaidEvent = { kind: 'paid', eventId: 'paid', eventType: 'paid', orderId: 'order', providerOrderId: 'remote-order', providerPaymentId: 'payment', paidAmount: '1.00', paidCurrency: 'USD', paidAmountCents: 100 }
/** 提交已由公共政策决定的首付命令，不在测试里重造金额或周期政策。 */
function command(remoteId = 'remote-sub'): Extract<PaymentCommit, { kind: 'activation' }> {
  return { kind: 'activation', accountIds: ['buyer'], ledger: { userId: 'buyer', delta: 10, reason: 'subscription', refId: 'order', idempotencyKey: 'order:order', expiresAt: end },
    order: { id: 'order', mode: 'paid', event, now }, event: { provider: 'mock', eventId: remoteId, eventType: 'paid', orderId: 'order', status: 'processed', error: null, payload: '{}', now },
    activation: { order: { id: 'order', user_id: 'buyer', package_id: 'starter', credits: 10, amount_cents: 100, currency: 'USD' }, subscription: {
      id: remoteId, user_id: 'buyer', provider: 'mock', provider_subscription_id: remoteId, provider_customer_id: 'customer', plan_id: 'starter', interval: 'month', credits_per_month: 10, amount_cents: 100, currency: 'USD', status: 'active', cancel_at_period_end: 0, current_period_start: now, current_period_end: end, current_order_id: 'order', grants_done: 1, next_grant_at: null, state_at: null, created_at: now, updated_at: now, ended_at: null } } }
}
for (const backend of ['d1', 'postgres'] as const) describe(`订阅激活持久化 ${backend}`, () => {
  /** 每个场景独占原生数据库和真实账务执行器。 */
  async function setup() {
    const h = await createBusinessHarness(backend)
    await h.seed(seed)
    return { ...h, store: createPaymentStore(h.d1 ? { backend: 'd1', database: h.d1 } : { backend: 'postgres', pool: h.pool! }) }
  }
  it('首付关联、有效期和完成身份一起持久化；同单不同订阅不能再发', async () => {
    const h = await setup()
    try {
      await h.store.commit(command())
      expect(await h.store.findSubscription('mock', 'remote-sub')).toMatchObject({ user_id: 'buyer', current_order_id: 'order', current_period_end: end })
      expect(await h.store.findPaidOrder('mock', 'payment')).toMatchObject({ subscription_id: 'remote-sub' })
      expect(await h.store.hasSubscriptionPurchase(command().activation!.order, 'remote-sub')).toBe(true)
      expect(await h.store.hasSubscriptionPurchase(command().activation!.order)).toBe(true)
      expect(await h.store.hasSubscriptionPurchase(command().activation!.order, 'another')).toBe(false)
      expect(await h.store.hasPurchase(command().activation!.order)).toBe(false)
      await h.database.execute("UPDATE orders SET credits=120 WHERE id='order'")
      expect(await h.store.hasSubscriptionPurchase({ ...command().activation!.order, credits: 120 }, 'remote-sub')).toBe(true)
      expect(await h.database.first('SELECT expires_at FROM credit_grants')).toEqual({ expires_at: end })
      await expect(h.store.commit(command('another'))).rejects.toThrow()
      expect(await h.store.findSubscription('mock', 'another')).toBeNull()
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
    } finally { await h.close() }
  })
  for (const target of ['orders', 'payment_events'] as const) it(`${target} 尾写失败全部回滚`, async () => {
    const h = await setup()
    try {
      if (backend === 'd1') await h.database.execute(`CREATE TRIGGER reject_activation BEFORE ${target === 'orders' ? 'UPDATE' : 'INSERT'} ON ${target} BEGIN SELECT RAISE(ABORT, 'activation_failure'); END`)
      else await h.database.execute(`ALTER TABLE ${target} ADD CONSTRAINT activation_failure CHECK (${target === 'orders' ? "status <> 'paid'" : "status <> 'processed'"})`)
      await expect(h.store.commit(command())).rejects.toThrow(/activation_failure/)
      expect(await h.store.findSubscription('mock', 'remote-sub')).toBeNull()
      expect(await h.store.seen('mock', 'remote-sub')).toBeNull()
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0, order: 'pending' })
    } finally { await h.close() }
  })
  it('同远端订阅用于另一订单时保留原生冲突，不能误认成功', async () => {
    const h = await setup()
    try {
      await h.store.commit(command())
      await h.seed({ userId: 'other', orderId: 'other-order', generationId: 'other-generation' })
      const input = command()
      input.accountIds = ['other']; input.order!.id = 'other-order'; input.event.eventId = 'other-event'; input.event.orderId = 'other-order'
      Object.assign(input.ledger!, { userId: 'other', refId: 'other-order', idempotencyKey: 'order:other-order' })
      Object.assign(input.activation!.order, { id: 'other-order', user_id: 'other' })
      Object.assign(input.activation!.subscription, { id: 'other-sub', user_id: 'other', current_order_id: 'other-order' })
      await expect(h.store.commit(input)).rejects.toThrow()
      expect(await h.store.hasSubscriptionPurchase(input.activation!.order, 'remote-sub')).toBe(false)
      expect(await h.store.seen('mock', 'other-event')).toBeNull()
    } finally { await h.close() }
  })
  it('并发首付只发一份邀请奖励；事件冲突不留下订阅', async () => {
    const h = await setup()
    try {
      await h.seed({ userId: 'inviter', orderId: 'inviter-order', generationId: 'inviter-generation' })
      await h.database.execute("INSERT INTO referrals(invitee_id,inviter_id,status,created_at) VALUES ('buyer','inviter','pending','2026-10-27T00:00:00.000Z')")
      const first = command(), second = command('second')
      first.referralCredits = second.referralCredits = 3
      const results = await Promise.allSettled([h.store.commit(first), h.store.commit(second)])
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
      expect(await h.database.first("SELECT credits FROM users WHERE id='inviter'")).toEqual({ credits: 3 })
      expect((await h.database.query('SELECT id FROM subscriptions'))).toHaveLength(1)
      expect((await h.database.query('SELECT id FROM payment_events'))).toHaveLength(1)
    } finally { await h.close() }
  })
  if (backend === 'postgres') it.each(["package_id='changed'", "credits=11", "amount_cents=101", "currency='EUR'", "status='refunded'", "user_id='other'"])('锁后重读拒绝过期规划 %s', async (patch) => {
      const h = await setup()
      try {
        await h.seed({ userId: 'other', orderId: 'other-order', generationId: 'other-generation' })
        await h.database.execute(`UPDATE orders SET ${patch} WHERE id='order'`)
        await expect(h.store.commit(command())).rejects.toBeInstanceOf(SubscriptionActivationConflictError)
        expect(await h.store.findSubscription('mock', 'remote-sub')).toBeNull()
        expect(await h.store.seen('mock', 'remote-sub')).toBeNull()
      } finally { await h.close() }
  })
})
