import type { Pool } from 'pg'
import { alignSubscriptionGrantStatement } from '../../credits'
import { SubscriptionStateConflictError, type PaymentStateCommit } from '../../payments/fulfillment-store'
import type { SubscriptionRow } from '../../types'
import { isCheckViolation } from './errors'
import { paymentEventWrite } from './payment-event-write'
import { alignPostgresSubscriptionGrant } from './postgres-expiry'
import { withPostgresAccountTransaction } from './postgres-transactions'
import { sameSubscriptionSnapshot, subscriptionSnapshotGuard } from './subscription-snapshot'

// 固定可写字段，不允许状态通知覆盖扣款归属或补发游标。
const columns = ['status', 'cancel_at_period_end', 'current_period_start', 'current_period_end',
  'provider_customer_id', 'plan_id', 'interval', 'credits_per_month', 'amount_cents', 'currency',
  'next_grant_at', 'ended_at', 'state_at', 'updated_at'] as const

/** 状态与批次校正属于同一次事件；完整快照失效时必须整体重新规划。 */
export async function commitSubscriptionState(
  source: { backend: 'd1'; database: D1Database } | { backend: 'postgres'; pool: Pool }, command: PaymentStateCommit,
) {
  const state = command.state
  const { expected, update, alignment } = state
  if (command.accountIds.length !== 1 || command.accountIds[0] !== expected.user_id
    || command.event.provider !== expected.provider || command.event.orderId !== expected.current_order_id
    || (alignment && (!update || alignment.subscriptionId !== expected.id || alignment.orderId !== expected.current_order_id
      || alignment.periodStart !== update.current_period_start || alignment.periodEnd !== update.current_period_end)))
    throw new Error('Subscription state identity mismatch')
  const write = paymentEventWrite(source.backend, command.event)
  if (source.backend === 'd1') {
    const db = source.database
    const statements = [subscriptionSnapshotGuard(db, expected), db.prepare('DELETE FROM subscription_guard'),
      db.prepare("DELETE FROM payment_events WHERE provider=? AND event_id=? AND status='failed'").bind(command.event.provider, command.event.eventId),
      db.prepare(write.sql).bind(...write.parameters)]
    if (update) {
      statements.push(db.prepare(`UPDATE subscriptions SET ${columns.map(key => `${key}=${key === 'state_at' ? 'COALESCE(?,state_at)' : '?'}`).join(',')} WHERE id=?`)
        .bind(...columns.map(key => update[key]), expected.id))
      if (alignment) statements.push(alignSubscriptionGrantStatement(db, alignment, command.event.now))
    }
    try {
      const result = await db.batch(statements)
      return { orderChanges: 0, eventChanges: result[3].meta.changes }
    } catch (error) {
      if (isCheckViolation(error, 'subscription_snapshot_guard')) throw new SubscriptionStateConflictError(expected.id)
      throw error
    }
  }
  return withPostgresAccountTransaction(source.pool, command.accountIds, async db => {
    // 行锁同时阻挡尚未迁移到统一账户锁的状态写入，比较发生在锁齐之后。
    const current = await db.first<SubscriptionRow>('SELECT * FROM subscriptions WHERE id=$1 FOR UPDATE', [expected.id])
    if (!sameSubscriptionSnapshot(current, expected)) throw new SubscriptionStateConflictError(expected.id)
    await db.execute("DELETE FROM payment_events WHERE provider=$1 AND event_id=$2 AND status='failed'", [command.event.provider, command.event.eventId])
    const recorded = await db.execute(write.sql, write.parameters)
    if (update) {
      await db.execute(`UPDATE subscriptions SET ${columns.map((key, i) => `${key}=${key === 'state_at' ? `COALESCE($${i + 1},state_at)` : `$${i + 1}`}`).join(',')} WHERE id=$${columns.length + 1}`,
        [...columns.map(key => update[key]), expected.id])
      if (alignment) await alignPostgresSubscriptionGrant(db, {
        kind: 'alignSubscriptionGrant', userId: expected.user_id, ...alignment, now: command.event.now,
      })
    }
    return { orderChanges: 0, eventChanges: recorded.changes }
  })
}
