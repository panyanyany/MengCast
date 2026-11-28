import { describe, expect, it } from 'vitest'
import { planSubscriptionRenewal } from '#/server/order-subscription-renewal-policy'
import type { PaidEvent, SubscriptionCharge } from '#/server/payments/types'
import type { SubscriptionRow } from '#/server/types'

const now = '2026-10-01T00:00:00.000Z'
const sub: SubscriptionRow = {
  id: 'sub_1', user_id: 'buyer', provider: 'stripe', provider_subscription_id: 'remote', provider_customer_id: 'customer',
  plan_id: 'monthly', interval: 'month', credits_per_month: 17, amount_cents: 1234, currency: 'USD',
  status: 'past_due', cancel_at_period_end: 1, current_period_start: null, current_period_end: null,
  current_order_id: 'ord_first', grants_done: 0, next_grant_at: null, state_at: now, created_at: now, updated_at: now, ended_at: null,
}
const event: PaidEvent = { kind: 'paid', eventId: 'evt_1', eventType: 'paid', orderId: 'ord_first',
  providerOrderId: null, providerPaymentId: 'pay_renew', paidAmount: '12.34', paidCurrency: 'USD', paidAmountCents: 1234 }
const charge: SubscriptionCharge = { providerSubscriptionId: 'remote' }

// 固定时间和锁价快照，避免测试随当前套餐配置或机器日期变化。
const plan = (patch: Partial<SubscriptionRow> = {}, paid: Partial<PaidEvent> = {}, period: Partial<SubscriptionCharge> = {}) =>
  planSubscriptionRenewal('stripe', { ...event, ...paid }, { ...charge, ...period }, { ...sub, ...patch }, now, 'prod_locked')

describe('续费纯计划', () => {
  it('锁定价格和月积分，订单号只由支付商与支付号派生', async () => {
    const first = await plan()
    const replay = await plan({}, { eventId: 'evt_retry', orderId: 'unrelated' })
    expect(first.mismatch).toBeNull()
    expect(first.command.order.id).toBe(replay.command.order.id)
    expect(first.command.order.id).toMatch(/^ord_[a-f0-9]{24}$/)
    expect(first.command.ledger).toEqual({ userId: 'buyer', delta: 17, reason: 'subscription', refId: first.command.order.id,
      idempotencyKey: `order:${first.command.order.id}`, expiresAt: '2026-11-01T00:00:00.000Z' })
    expect(first.command.expected).toEqual(sub)
    expect(first.command.subscription).toMatchObject({ status: 'active', cancel_at_period_end: 0, provider_customer_id: 'customer' })
    expect((await plan({}, { providerPaymentId: 'pay_other' })).command.order.id).not.toBe(first.command.order.id)
  })

  it('少付或商品不符保持待处理，不用当前套餐重定价', async () => {
    const underpaid = await plan({}, { paidAmountCents: 1233 })
    expect(underpaid.mismatch).toBe('paid 1233 < price 1234 USD')
    expect(underpaid.command.order.status).toBe('pending')
    expect((await plan({}, { productId: 'prod_other' })).mismatch).toBe('product prod_other is not prod_locked (monthly)')
  })

  it('Waffo 无周期沿用状态事件已推进的一期，一天边界则重新推算', async () => {
    const advanced = { current_period_start: '2026-09-28T00:00:00.000Z', current_period_end: '2026-10-28T00:00:00.000Z' }
    expect((await plan(advanced)).command.subscription).toMatchObject(advanced)
    expect((await plan({ ...advanced, current_period_end: '2026-10-02T00:00:00.000Z' })).command.subscription)
      .toMatchObject({ current_period_start: now, current_period_end: '2026-11-01T00:00:00.000Z' })
  })

  it('显式周期优先，年付只发首月积分并安排下一月', async () => {
    const { command } = await plan({ interval: 'year' }, {}, {
      periodStart: '2026-01-31T00:00:00.000Z', periodEnd: '2027-01-31T00:00:00.000Z', providerCustomerId: 'new_customer' })
    expect(command.ledger.expiresAt).toBe('2026-02-28T00:00:00.000Z')
    expect(command.subscription).toMatchObject({ grants_done: 1, next_grant_at: '2026-02-28T00:00:00.000Z', provider_customer_id: 'new_customer' })
  })

  it.each(['canceled', 'expired'] as const)('迟到付款不复活 %s 订阅', async (status) => {
    expect((await plan({ status })).command.subscription).toMatchObject({ status, cancel_at_period_end: 1 })
  })
})
