import type { Pool } from 'pg'
import type { SubscriptionGrantStore, PaymentFulfillmentStore, PaymentEventRecord } from '../../payments/fulfillment-store'
import type { OrderRow, SubscriptionRow } from '../../types'
import { createD1Database } from './d1'
import { createPostgresDatabase } from './postgres'
import { withPostgresAccountTransaction } from './postgres-transactions'
import { paymentEventWrite } from './payment-event-write'
import { createSubscriptionGrantStore } from './subscription-grant-write'
import { createPaymentCommit } from './payment-commit'

/** 原生参数标记由适配入口选择；不接受或翻译调用方 SQL。 */
export function createPaymentStore(source: { backend: 'd1'; database: D1Database } | { backend: 'postgres'; pool: Pool }): PaymentFulfillmentStore & SubscriptionGrantStore {
  const database = source.backend === 'd1' ? createD1Database(source.database) : createPostgresDatabase(source.pool)
  const p = (index: number) => source.backend === 'd1' ? '?' : `$${index}`
  const eventWrite = (event: PaymentEventRecord) => paymentEventWrite(source.backend, event)
  return {
    ...createSubscriptionGrantStore(source),
    async seen(provider, eventId) {
      return (await database.first<{ status: string }>(`SELECT status FROM payment_events WHERE provider=${p(1)} AND event_id=${p(2)}`, [provider, eventId]))?.status ?? null
    },
    async findOrder(provider, event) {
      if (event.orderId) {
        const order = await database.first<OrderRow>(`SELECT * FROM orders WHERE id=${p(1)} AND provider=${p(2)}`, [event.orderId, provider])
        if (order) return order
      }
      if ('providerPaymentId' in event && event.providerPaymentId) {
        const order = await database.first<OrderRow>(`SELECT * FROM orders WHERE provider=${p(1)} AND provider_payment_id=${p(2)}`, [provider, event.providerPaymentId])
        if (order) return order
      }
      return 'providerOrderId' in event && event.providerOrderId ? database.first<OrderRow>(`SELECT * FROM orders WHERE provider=${p(1)} AND (provider_session_id=${p(2)} OR provider_order_id=${p(3)})`, [provider, event.providerOrderId, event.providerOrderId]) : null
    },
    async findSubscription(provider, remoteId) {
      return database.first<SubscriptionRow>(`SELECT * FROM subscriptions WHERE provider=${p(1)} AND provider_subscription_id=${p(2)}`, [provider, remoteId])
    },
    async findPaidOrder(provider, paymentId) {
      return database.first<OrderRow>(`SELECT * FROM orders WHERE provider=${p(1)} AND provider_payment_id=${p(2)} AND status IN ('paid','refunded')`, [provider, paymentId])
    },
    async hasSubscriptionPurchase(order, remoteId) {
      // 套餐与订单累计额度会变化；以稳定流水和同时间原始批次证明历史入账，不检查剩余额度。
      return !!await database.first(`SELECT 1 FROM orders o JOIN subscriptions s ON s.id=o.subscription_id
        JOIN credit_ledger l ON l.idempotency_key=${p(1)} WHERE o.id=${p(2)} AND o.user_id=${p(3)}
        AND s.user_id=o.user_id AND s.provider=o.provider ${remoteId === undefined ? '' : `AND s.provider_subscription_id=${p(4)}`}
        AND l.user_id=o.user_id AND l.reason='subscription' AND l.delta>0 AND l.delta<=o.credits
        AND l.ref_id=o.id AND EXISTS (SELECT 1 FROM credit_grants g WHERE g.user_id=l.user_id
          AND g.source='subscription' AND g.ref_id=o.id AND g.amount=l.delta AND g.created_at=l.created_at)`, [`order:${order.id}`, order.id, order.user_id, ...(remoteId === undefined ? [] : [remoteId])])
    },
    async hasPurchase(order) {
      // 早期流水可能未填 ref；稳定订单键、账户、原因和金额必须全部相符，非空 ref 也必须指回本单。
      return !!await database.first(`SELECT 1 FROM credit_ledger WHERE idempotency_key=${p(1)} AND user_id=${p(2)}
        AND reason='purchase' AND delta=${p(3)} AND (ref_id=${p(4)} OR ref_id IS NULL)`, [`order:${order.id}`, order.user_id, order.credits, order.id])
    },
    commit: createPaymentCommit(source),
    async failPendingOrder({ order, event }) {
      // 失败通知只能影响同一账户、支付商及订单，事件须与条件状态更新原子提交。
      if (order.id !== event.orderId || order.provider !== event.provider || event.status !== 'processed')
        throw new Error('Failed payment identity mismatch')
      const write = eventWrite(event)
      if (source.backend === 'd1') {
        const db = source.database
        await db.batch([
          db.prepare(`INSERT INTO payment_guard(ok) SELECT CASE WHEN EXISTS
            (SELECT 1 FROM orders WHERE id=? AND user_id=? AND provider=?) THEN 1 ELSE 0 END`)
            .bind(order.id, order.user_id, order.provider),
          db.prepare('DELETE FROM payment_guard'),
          db.prepare("UPDATE orders SET status='failed',updated_at=? WHERE id=? AND status='pending'").bind(event.now, order.id),
          db.prepare("DELETE FROM payment_events WHERE provider=? AND event_id=? AND status='failed'").bind(event.provider, event.eventId),
          db.prepare(write.sql).bind(...write.parameters),
        ])
      } else await withPostgresAccountTransaction(source.pool, [order.user_id], async (db) => {
        const current = await db.first<OrderRow>('SELECT * FROM orders WHERE id=$1', [order.id])
        // 与真正付款共享账户锁，锁后复核归属；终态不再被失败事件覆盖。
        if (!current || current.user_id !== order.user_id || current.provider !== order.provider)
          throw new Error('Failed payment identity mismatch')
        await db.execute("UPDATE orders SET status='failed',updated_at=$1 WHERE id=$2 AND status='pending'", [event.now, order.id])
        await db.execute("DELETE FROM payment_events WHERE provider=$1 AND event_id=$2 AND status='failed'", [event.provider, event.eventId])
        await db.execute(write.sql, write.parameters)
      })
    },
    async recordFailure(event) {
      if (event.status !== 'failed') throw new Error('Expected failed payment event')
      const write = eventWrite(event)
      // 失败日志不能覆盖已成功记录；记录故障仍由共享业务保留原异常优先级。
      await database.execute(`${write.sql} ON CONFLICT(provider,event_id) DO UPDATE SET status=excluded.status,error=excluded.error,order_id=excluded.order_id WHERE payment_events.status='failed'`, write.parameters)
    },
  }
}
