import { checkPaidEvent } from './order-payment-helpers'
import { addInterval, grantWindow, nextGrantAt } from './domain/subscription-calendar'
import { sha256Hex } from './util'
import type { SubscriptionRenewalCommand } from './payments/fulfillment-store'
import type { PaidEvent, PaymentProviderId, SubscriptionCharge } from './payments/types'
import type { SubscriptionRow } from './domain/rows'

/** 仅规划续费；时间和商品映射由入口提供，不读取数据库或运行环境。 */
export async function planSubscriptionRenewal(
  provider: PaymentProviderId, event: PaidEvent, charge: SubscriptionCharge,
  sub: SubscriptionRow, now: string, productId: string | null,
): Promise<{ mismatch: string | null; command: SubscriptionRenewalCommand }> {
  const orderId = `ord_${(await sha256Hex(`${provider}:${event.providerPaymentId}`)).slice(0, 24)}`
  const mismatch = checkPaidEvent({ package_id: sub.plan_id, amount_cents: sub.amount_cents, currency: sub.currency }, event, productId)
  // Waffo 状态通知可能先推进周期，付款通知缺周期时沿用已推进的一期。
  const keepPeriod = !charge.periodStart && sub.current_period_start && sub.current_period_end &&
    Date.parse(sub.current_period_end) > Date.parse(now) + 86400_000
  const periodStart = charge.periodStart ?? (keepPeriod ? sub.current_period_start! : now)
  const period = { interval: sub.interval, current_period_start: periodStart,
    current_period_end: charge.periodEnd ?? (keepPeriod ? sub.current_period_end! : addInterval(periodStart, sub.interval)) }
  const recoverable = sub.status === 'active' || sub.status === 'past_due'
  return { mismatch, command: {
    expected: { ...sub }, order: { id: orderId, status: mismatch ? 'pending' : 'paid', event, now },
    ledger: { userId: sub.user_id, delta: sub.credits_per_month, reason: 'subscription', refId: orderId,
      idempotencyKey: `order:${orderId}`, expiresAt: grantWindow(period, 0).expiresAt },
    // 已终止的订阅可以补记实际付款，但不能因迟到扣款恢复订阅。
    subscription: { current_order_id: orderId, current_period_start: period.current_period_start,
      current_period_end: period.current_period_end, grants_done: 1, next_grant_at: nextGrantAt(period, 1),
      provider_customer_id: charge.providerCustomerId ?? sub.provider_customer_id,
      status: recoverable ? 'active' : sub.status, cancel_at_period_end: recoverable ? 0 : sub.cancel_at_period_end, updated_at: now },
  } }
}
