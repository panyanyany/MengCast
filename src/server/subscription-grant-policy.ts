import type { LedgerEntry } from './domain/ledger'
import { grantWindow, nextGrantAt } from './domain/subscription-calendar'
import type { SubscriptionRow } from './domain/rows'

export type SubscriptionGrantPlan =
  | { kind: 'notDue' }
  | { kind: 'stop'; nextGrantAt: null }
  | { kind: 'skipExpired'; grantsDone: number; nextGrantAt: string | null }
  | { kind: 'grantValid'; grantsDone: number; nextGrantAt: string | null; ledger: LedgerEntry }

/** 每次只规划一个月；停机期间过期的月份只推进游标，不补发已失效积分。 */
export function planSubscriptionGrant(sub: SubscriptionRow, orderStatus: string | null, now: string): SubscriptionGrantPlan {
  // 新读取的上下文可能已经被续费推进；未来或清空的游标不应被旧扫描结果覆盖。
  if (!sub.next_grant_at || sub.next_grant_at > now) return { kind: 'notDue' }
  if (sub.status !== 'active' || orderStatus !== 'paid' || !sub.current_order_id || !sub.current_period_start || !sub.current_period_end) {
    return { kind: 'stop', nextGrantAt: null }
  }
  const k = sub.grants_done
  const window = grantWindow(sub, k)
  const cursor = { grantsDone: k + 1, nextGrantAt: nextGrantAt(sub, k + 1) }
  if (window.expiresAt <= now) return { kind: 'skipExpired', ...cursor }
  return { kind: 'grantValid', ...cursor, ledger: {
    userId: sub.user_id, delta: sub.credits_per_month, reason: 'subscription', refId: sub.current_order_id,
    idempotencyKey: `subscription_grant:${sub.current_order_id}:${k}`,
    note: `${sub.plan_id} month ${k + 1}`, expiresAt: window.expiresAt,
  } }
}
