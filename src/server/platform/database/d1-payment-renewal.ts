import { SubscriptionRenewalConflictError, type PaymentRenewalCommit } from '../../payments/fulfillment-store'
import type { OrderRow, SubscriptionRow } from '../../types'
import { paymentEventWrite } from './payment-event-write'
import { sameSubscriptionSnapshot, subscriptionSnapshotGuard } from './subscription-snapshot'
import { ledgerStatements } from '../../credits'
import { isCheckViolation } from './errors'
import { paymentRenewalIdentity } from './payment-renewal-identity'

/** 续费事件、订单、订阅和积分在同一平台原生事务内提交。 */
export async function commitD1Renewal(database: D1Database, command: PaymentRenewalCommit) {
  const { r, sub, order, event, id } = await paymentRenewalIdentity(command)
  const eventWrite = (record: typeof command.event) => paymentEventWrite('d1', record)

  const db = database
  const current = await db.prepare('SELECT * FROM subscriptions WHERE id=?').bind(sub.id).first<SubscriptionRow>()
  if (!sameSubscriptionSnapshot(current, sub))
    throw new SubscriptionRenewalConflictError(sub.id)
  const previous = sub.current_order_id ? await db.prepare('SELECT * FROM orders WHERE id=?').bind(sub.current_order_id).first<OrderRow>() : null
  if (previous && (previous.user_id !== sub.user_id || previous.provider !== sub.provider))
    throw new Error('Subscription renewal attribution owner mismatch')
  const existing = await db.prepare('SELECT * FROM orders WHERE id=?').bind(id).first<OrderRow>()
  if (existing && (existing.status !== 'pending' || existing.user_id !== sub.user_id || existing.provider !== sub.provider
    || existing.subscription_id !== sub.id || existing.provider_payment_id !== event.providerPaymentId
    || existing.package_id !== sub.plan_id || existing.credits !== sub.credits_per_month
    || existing.amount_cents !== sub.amount_cents || existing.currency !== sub.currency))
    throw new Error('Subscription renewal existing order mismatch')
  const guard = (sql: string, parameters: (string | number | null)[]) => db.prepare(
    `INSERT INTO subscription_guard(ok) SELECT CASE WHEN ${sql} THEN 1 ELSE 0 END`).bind(...parameters)
  const statements = [subscriptionSnapshotGuard(db, sub)]
  // 归因来源与待恢复订单也须同批证明，不能靠预读后零行更新继续发积分。
  statements.push(previous
    ? guard('EXISTS (SELECT 1 FROM orders WHERE id=? AND user_id=? AND provider=?)', [previous.id, sub.user_id, sub.provider])
    : guard('NOT EXISTS (SELECT 1 FROM orders WHERE id IS ?)', [sub.current_order_id]))
  const identity = ['id','status','user_id','provider','subscription_id','provider_payment_id','package_id','credits','amount_cents','currency'] as const
  statements.push(existing
    ? guard(`EXISTS (SELECT 1 FROM orders WHERE ${identity.map((key) => `${key} IS ?`).join(' AND ')})`, identity.map((key) => existing[key]))
    : guard('NOT EXISTS (SELECT 1 FROM orders WHERE id=?)', [id]), db.prepare('DELETE FROM subscription_guard'))
  statements.push(db.prepare("DELETE FROM payment_events WHERE provider=? AND event_id=? AND status='failed'").bind(command.event.provider, command.event.eventId))
  const write = eventWrite(command.event)
  statements.push(db.prepare(write.sql).bind(...write.parameters))
  if (existing) {
    statements.push(db.prepare(`UPDATE orders SET status=?,provider_order_id=?,paid_amount=?,paid_currency=?,
      paid_amount_cents=?,paid_at=?,updated_at=? WHERE id=?`).bind(order.status, sub.provider_subscription_id,
      event.paidAmount, event.paidCurrency, event.paidAmountCents, order.status === 'paid' ? order.now : null, order.now, id))
  } else {
    statements.push(db.prepare(`INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,status,
      provider_order_id,provider_payment_id,paid_amount,paid_currency,paid_amount_cents,subscription_id,source,medium,campaign,
      country,device,attribution,created_at,paid_at,updated_at)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,o.source,o.medium,o.campaign,o.country,o.device,o.attribution,?,?,?
      FROM (SELECT 1) seed LEFT JOIN orders o ON o.id IS ?`).bind(id, sub.user_id, sub.provider, sub.plan_id, sub.credits_per_month,
      sub.amount_cents, sub.currency, order.status, sub.provider_subscription_id, event.providerPaymentId, event.paidAmount,
      event.paidCurrency, event.paidAmountCents, sub.id, order.now, order.status === 'paid' ? order.now : null, order.now, sub.current_order_id))
  }
  if (order.status === 'paid') {
    statements.push(...ledgerStatements(db, r.ledger))
    const updates = ['current_order_id','current_period_start','current_period_end','grants_done','next_grant_at',
      'provider_customer_id','status','cancel_at_period_end','updated_at'] as const
    statements.push(db.prepare(`UPDATE subscriptions SET ${updates.map((key) => `${key}=?`).join(',')} WHERE id=?`)
      .bind(...updates.map((key) => r.subscription[key]), sub.id))
  }
  try {
    const result = await db.batch(statements)
    return { eventChanges: result[5].meta.changes, orderChanges: result[6].meta.changes }
  } catch (error) {
    if (isCheckViolation(error, 'subscription_snapshot_guard')) throw new SubscriptionRenewalConflictError(sub.id)
    throw error
  }

}
