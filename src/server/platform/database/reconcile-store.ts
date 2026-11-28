import type { ReconcileStore, ReconcileCandidateStore } from '../../reconcile-store'
import type { OrderRow } from '../../types'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** 固定条件更新同时检查节流与人工复核，外部查单不占用数据库事务。 */
function createStore(db: RuntimeDatabase, marker: (index: number) => string, dialect: 'd1' | 'postgres'): ReconcileStore & ReconcileCandidateStore {
  return {
    async scanDue({ now, userId }) {
      const timestamp = Date.parse(now)
      const parameters = [new Date(timestamp - 10 * 60_000).toISOString(),
        new Date(timestamp - 24 * 3600_000).toISOString(), now, userId ?? null]
      const p = (index: number) => dialect === 'd1' ? `?${index}` : `$${index}`
      // SQLite坏日期参与运算为NULL；PG仅对可解析持久时间作转换，保持同样不选中。
      const instant = (column: string) => dialect === 'd1' ? `julianday(${column})`
        : `(CASE WHEN pg_input_is_valid(${column}, 'timestamp with time zone') THEN ${column}::timestamptz END)`
      const user = dialect === 'd1' ? p(4) : `${p(4)}::text`
      const age = `${instant(p(3))} - ${instant('o.created_at')}`
      const priorAge = `${instant('o.last_reconciled_at')} - ${instant('o.created_at')}`
      return db.query<OrderRow>(`SELECT * FROM orders o WHERE o.status='pending'
        AND o.created_at<=${p(1)} AND o.created_at>${p(2)} AND (${user} IS NULL OR o.user_id=${user})
        AND o.provider_session_id IS NOT NULL
        AND (o.last_reconciled_at IS NULL OR ${age} >= 2 * (${priorAge}))
        AND NOT EXISTS (SELECT 1 FROM payment_events e WHERE e.order_id=o.id AND e.status='mismatch')
        ORDER BY o.created_at LIMIT 10`, parameters)
    },
    async claim({ orderId, now, cutoff }) {
      const order = await db.first<OrderRow>(`UPDATE orders SET last_reconciled_at=${marker(1)}
        WHERE id=${marker(2)} AND status NOT IN ('paid','refunded')
        AND (last_reconciled_at IS NULL OR last_reconciled_at<=${marker(3)})
        AND NOT EXISTS (SELECT 1 FROM payment_events WHERE order_id=orders.id AND status='mismatch')
        RETURNING *`, [now, orderId, cutoff])
      if (order) return { status: 'claimed', order }
      // 零行不是驱动故障；同一次诊断读取区分当前终态、复核与节流。
      const current = await db.first<{ status: string; review: number }>(`SELECT status,
        CASE WHEN EXISTS (SELECT 1 FROM payment_events WHERE order_id=orders.id AND status='mismatch')
        THEN 1 ELSE 0 END AS review FROM orders WHERE id=${marker(1)}`, [orderId])
      if (!current || current.status === 'paid' || current.status === 'refunded') return { status: 'skipped' }
      return { status: current.review ? 'review' : 'throttled' }
    },
  }
}

/** D1 原生 UPDATE RETURNING，不把认领扩展为账务事务。 */
export function createD1ReconcileStore(db: D1Database): ReconcileStore & ReconcileCandidateStore {
  return createStore(createD1Database(db), () => '?', 'd1')
}

/** PostgreSQL 参数只用于本模块固定 SQL，不接收任意方言改写。 */
export function createPostgresReconcileStore(connection: PostgresConnection): ReconcileStore & ReconcileCandidateStore {
  return createStore(createPostgresDatabase(connection), index => `$${index}`, 'postgres')
}
