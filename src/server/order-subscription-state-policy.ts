import { findPlan } from '#/config/site'
import { grantWindow, nextGrantAt } from './domain/subscription-calendar'
import type { FulfillmentResult } from './orders'
import type { SubscriptionStateCommand } from './payments/fulfillment-store'
import type { SubscriptionEvent } from './payments/types'
import type { SubscriptionRow } from './domain/rows'

/** 规划订阅状态；入口提供时间与商品映射，执行器负责快照校验和原子提交。 */
export function planSubscriptionState(
  sub: SubscriptionRow, event: SubscriptionEvent, now: string, products: Record<string, string>,
): { command: SubscriptionStateCommand; result: FulfillmentResult } {
  const occurredAt = event.occurredAt && !Number.isNaN(Date.parse(event.occurredAt)) ? new Date(event.occurredAt).toISOString() : null
  if (occurredAt && sub.state_at && occurredAt < sub.state_at) {
    return { result: { status: 'ignored', orderId: sub.current_order_id, note: 'stale subscription event' }, command: { expected: { ...sub }, update: null } }
  }
  const planId = event.planId ?? Object.keys(products).find((id) => event.productId && products[id] === event.productId) ?? null
  const plan = planId && planId !== sub.plan_id ? findPlan(planId) : undefined
  const next = {
    ...sub,
    status: event.status ?? sub.status,
    cancel_at_period_end: event.cancelAtPeriodEnd === null ? sub.cancel_at_period_end : event.cancelAtPeriodEnd ? 1 : 0,
    current_period_start: event.periodStart ?? sub.current_period_start,
    current_period_end: event.periodEnd ?? sub.current_period_end,
    provider_customer_id: event.providerCustomerId ?? sub.provider_customer_id,
    ...(plan ? { plan_id: plan.id, interval: plan.interval, credits_per_month: plan.credits, amount_cents: plan.priceCents, currency: plan.currency } : {}),
  }
  const ended = next.status === 'canceled' || next.status === 'expired'
  // 年付补发和当期积分的到期时间跟着周期走：同一期内的校正（付款时推算的周期与支付商相差几小时，
  // Waffo 的周期还只到日期）重算下次补发、对齐当期批次的到期时间；已经是新的一期（续费扣款还没到）先停发，等扣款入账时重新开始
  let nextGrant = sub.next_grant_at
  let alignment: SubscriptionStateCommand['alignment']
  if (ended) nextGrant = null
  else if (
    (next.current_period_start !== sub.current_period_start || next.current_period_end !== sub.current_period_end) &&
    next.current_period_start &&
    next.current_period_end
  ) {
    const sameCycle = sub.current_period_start && Math.abs(Date.parse(next.current_period_start) - Date.parse(sub.current_period_start)) < 2 * 86400_000
    nextGrant = sameCycle ? nextGrantAt(next, sub.grants_done) : null
    if (sameCycle && sub.current_order_id && sub.grants_done > 0) {
      alignment = {
        subscriptionId: sub.id,
        orderId: sub.current_order_id,
        periodStart: next.current_period_start,
        periodEnd: next.current_period_end,
        expiresAt: grantWindow(next, sub.grants_done - 1).expiresAt,
      }
    }
  }
  return { result: { status: 'processed', orderId: sub.current_order_id }, command: {
    expected: { ...sub }, alignment,
    update: { status: next.status, cancel_at_period_end: next.cancel_at_period_end,
      current_period_start: next.current_period_start, current_period_end: next.current_period_end,
      provider_customer_id: next.provider_customer_id, plan_id: next.plan_id, interval: next.interval,
      credits_per_month: next.credits_per_month, amount_cents: next.amount_cents, currency: next.currency,
      next_grant_at: nextGrant, ended_at: ended ? (sub.ended_at ?? now) : null,
      state_at: occurredAt, updated_at: now },
  } }
}
