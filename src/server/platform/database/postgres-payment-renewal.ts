import type { Pool } from 'pg'
import { SubscriptionRenewalConflictError, type PaymentRenewalCommit } from '../../payments/fulfillment-store'
import type { OrderRow, SubscriptionRow } from '../../types'
import { paymentEventWrite } from './payment-event-write'
import { sameSubscriptionSnapshot } from './subscription-snapshot'
import { withPostgresAccountTransaction } from './postgres-transactions'
import { applyPostgresLedger } from './postgres-credits'
import { paymentRenewalIdentity } from './payment-renewal-identity'

/** 续费事件、订单、订阅和积分在同一平台原生事务内提交。 */
export async function commitPostgresRenewal(pool: Pool, command: PaymentRenewalCommit) {
  const { r, sub, order, event, id } = await paymentRenewalIdentity(command)
  const eventWrite = (record: typeof command.event) => paymentEventWrite('postgres', record)
  return withPostgresAccountTransaction(pool, command.accountIds, async (db) => {
    const current = await db.first<SubscriptionRow>('SELECT * FROM subscriptions WHERE id=$1', [sub.id])
    // 锁后逐字段核对完整订阅；状态通知或另一次续费推进后必须重新规划。
    if (!sameSubscriptionSnapshot(current, sub))
      throw new SubscriptionRenewalConflictError(sub.id)
    const previous = sub.current_order_id ? await db.first<OrderRow>('SELECT * FROM orders WHERE id=$1', [sub.current_order_id]) : null
    if (previous && (previous.user_id !== sub.user_id || previous.provider !== sub.provider))
      throw new Error('Subscription renewal attribution owner mismatch')
    const existing = await db.first<OrderRow>('SELECT * FROM orders WHERE id=$1', [id])
    // 金额异常的待处理续费允许后续正确通知原地恢复，完成付款仍保留原生冲突。
    if (existing && (existing.status !== 'pending' || existing.user_id !== sub.user_id || existing.provider !== sub.provider
      || existing.subscription_id !== sub.id || existing.provider_payment_id !== event.providerPaymentId
      || existing.package_id !== sub.plan_id || existing.credits !== sub.credits_per_month
      || existing.amount_cents !== sub.amount_cents || existing.currency !== sub.currency))
      throw new Error('Subscription renewal existing order mismatch')
    await db.execute("DELETE FROM payment_events WHERE provider=$1 AND event_id=$2 AND status='failed'", [command.event.provider, command.event.eventId])
    const write = eventWrite(command.event)
    const recorded = await db.execute(write.sql, write.parameters)
    let orderChanges: number
    if (existing) {
      orderChanges = (await db.execute(`UPDATE orders SET status=$1,provider_order_id=$2,paid_amount=$3,paid_currency=$4,
        paid_amount_cents=$5,paid_at=$6,updated_at=$7 WHERE id=$8`, [order.status, sub.provider_subscription_id,
        event.paidAmount, event.paidCurrency, event.paidAmountCents, order.status === 'paid' ? order.now : null, order.now, id])).changes
    } else {
      orderChanges = (await db.execute(`INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,status,
        provider_order_id,provider_payment_id,paid_amount,paid_currency,paid_amount_cents,subscription_id,source,medium,campaign,
        country,device,attribution,created_at,paid_at,updated_at)
        SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,o.source,o.medium,o.campaign,o.country,o.device,o.attribution,$15,$16,$15
        FROM (SELECT 1) seed LEFT JOIN orders o ON o.id=$17`, [id, sub.user_id, sub.provider, sub.plan_id, sub.credits_per_month,
        sub.amount_cents, sub.currency, order.status, sub.provider_subscription_id, event.providerPaymentId, event.paidAmount,
        event.paidCurrency, event.paidAmountCents, sub.id, order.now, order.status === 'paid' ? order.now : null, sub.current_order_id])).changes
    }
    if (order.status === 'paid') {
      await applyPostgresLedger(db, r.ledger)
      const columns = ['current_order_id','current_period_start','current_period_end','grants_done','next_grant_at',
        'provider_customer_id','status','cancel_at_period_end','updated_at'] as const
      await db.execute(`UPDATE subscriptions SET ${columns.map((key, i) => `${key}=$${i + 1}`).join(',')} WHERE id=$${columns.length + 1}`,
        [...columns.map((key) => r.subscription[key]), sub.id])
    }
    return { orderChanges, eventChanges: recorded.changes }
  })

}
