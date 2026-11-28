import type { SubscriptionRow } from '../../types'

/** 固定完整订阅列；首付写入与续费竞争断言共享同一白名单。 */
export const subscriptionColumns = ['id','user_id','provider','provider_subscription_id','provider_customer_id','plan_id','interval',
  'credits_per_month','amount_cents','currency','status','cancel_at_period_end','current_period_start','current_period_end',
  'current_order_id','grants_done','next_grant_at','state_at','created_at','updated_at','ended_at'] as const

/** PG 调用方须先取得账户锁再读当前行；任何订阅字段推进均须重新规划。 */
export function sameSubscriptionSnapshot(current: SubscriptionRow | null, expected: SubscriptionRow): boolean {
  return !!current && subscriptionColumns.every((key) => current[key] === expected[key])
}

/** D1 的 NULL 使用 IS 比较；断言必须放进账务与业务写入的同一个 batch。 */
export function subscriptionSnapshotGuard(database: D1Database, expected: SubscriptionRow): D1PreparedStatement {
  return database.prepare(`INSERT INTO subscription_guard(ok) SELECT CASE WHEN EXISTS
    (SELECT 1 FROM subscriptions WHERE ${subscriptionColumns.map((key) => `${key} IS ?`).join(' AND ')}) THEN 1 ELSE 0 END`)
    .bind(...subscriptionColumns.map((key) => expected[key]))
}
