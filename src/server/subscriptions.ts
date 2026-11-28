// 订阅：状态、周期与积分发放。扣款事件（首付、续费）和状态事件的处理在 orders.ts，这里放不依赖事件的部分：
// - 周期推算：支付商没给周期时按付款时间加计费周期（按日历月加，1 月 31 日 + 1 个月 = 2 月底）
// - 积分发放：每月发 credits_per_month，当期结束作废；年付每个月由 Cron 补发一次（grantDueSubscriptions）
// - 查询与展示：账单页卡片、后台、注销和重复订阅的判断
import { findPlan } from '#/config/site'
import { runSubscriptionGrants, type SubscriptionGrantDependencies } from './subscription-grants'
import type { PaymentProvider, SubscriptionRef } from './payments/types'
import type { SubscriptionRow, UserRow } from './domain/rows'
import type { SubscriptionAccountStore } from './subscription-account-store'
import { ApiError, nowIso } from './util'

export { addMonths, addInterval, grantWindow, nextGrantAt } from './domain/subscription-calendar'

// 仍在生效：active 或 past_due，且不是“已到期取消、当期也结束了”（状态 webhook 丢失时不至于永远卡住新订阅）
export const LIVE_SUBSCRIPTION_SQL = `status IN ('active', 'past_due') AND NOT (cancel_at_period_end = 1 AND current_period_end < ?)`

/** 查询业务只使用账户存储，宿主选择真实数据库。 */
export function liveSubscription(store: SubscriptionAccountStore, userId: string, now = nowIso()) {
  return store.live(userId, now)
}

/** 最新订阅查询不隐式读取平台绑定。 */
export function latestSubscription(store: SubscriptionAccountStore, userId: string) {
  return store.latest(userId)
}

// 账单页展示的状态：已到期取消且当期结束、但还没收到终止 webhook 的，按 canceled 显示
export function effectiveStatus(sub: Pick<SubscriptionRow, 'status' | 'cancel_at_period_end' | 'current_period_end'>, now = nowIso()) {
  if (sub.status !== 'canceled' && sub.status !== 'expired' && sub.cancel_at_period_end && sub.current_period_end && sub.current_period_end < now) {
    return 'canceled' as const
  }
  return sub.status
}

export function publicSubscription(sub: SubscriptionRow, now = nowIso()) {
  return {
    id: sub.id,
    provider: sub.provider,
    planId: sub.plan_id,
    interval: sub.interval,
    creditsPerMonth: sub.credits_per_month,
    amountCents: sub.amount_cents,
    currency: sub.currency,
    status: effectiveStatus(sub, now),
    cancelAtPeriodEnd: sub.cancel_at_period_end === 1,
    currentPeriodStart: sub.current_period_start,
    currentPeriodEnd: sub.current_period_end,
    nextGrantAt: sub.next_grant_at,
    createdAt: sub.created_at,
    endedAt: sub.ended_at,
  }
}

export function subscriptionRef(sub: SubscriptionRow, user: Pick<UserRow, 'id' | 'email'>): SubscriptionRef {
  return { providerSubscriptionId: sub.provider_subscription_id, providerCustomerId: sub.provider_customer_id, user: { id: user.id, email: user.email } }
}

/** 本人订阅服务只需持久化与支付商选择能力。 */
export interface SubscriptionDependencies {
  store: SubscriptionAccountStore
  providerFor(id: string): PaymentProvider | null
}

// 先调用支付商，再写本地时间；外部成功与数据库写入不构成跨系统事务。
export async function setCancelAtPeriodEnd(dependencies: SubscriptionDependencies, user: UserRow, cancel: boolean) {
  const sub = await liveSubscription(dependencies.store, user.id)
  if (!sub) throw new ApiError(404, 'subscription_not_found')
  if ((sub.cancel_at_period_end === 1) === cancel) return sub
  const provider = dependencies.providerFor(sub.provider)
  const action = cancel ? provider?.cancelSubscription : provider?.resumeSubscription
  // Waffo 的恢复只能由买家在客户门户里操作
  if (!provider || !action) throw new ApiError(409, cancel ? 'subscription_cancel_unsupported' : 'subscription_resume_in_portal')
  await action.call(provider, subscriptionRef(sub, user))
  const now = nowIso()
  const updated = await dependencies.store.setCancel({ subscriptionId: sub.id, userId: user.id, cancel, now })
  if (!updated) throw new ApiError(404, 'subscription_not_found')
  return updated
}

export function planForSubscription(sub: Pick<SubscriptionRow, 'plan_id'>) {
  return findPlan(sub.plan_id) ?? null
}

/** 周期维护显式提供补发能力，沿用统一发放编排。 */
export function grantDueSubscriptions(dependencies: SubscriptionGrantDependencies, options: { now?: number; userId?: string } = {}) {
  return runSubscriptionGrants(dependencies, options)
}
