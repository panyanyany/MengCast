import type { BillingLedgerEntry, BillingQueryStore, ExpiringCredits } from '../../billing-query-store'
import type { OrderRow } from '../../types'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** 参数和聚合表达式只供下列固定查询使用，业务层不提交方言或 SQL。 */
function createBillingQueryStore(db: RuntimeDatabase, dialect: 'd1' | 'postgres'): BillingQueryStore {
  const p = (index: number) => dialect === 'd1' ? '?' : `$${index}`
  const sum = dialect === 'd1' ? 'SUM(remaining)' : 'SUM(remaining)::double precision'
  return {
    listLedger(userId, limit, offset) {
      return db.query<BillingLedgerEntry>(`SELECT id,delta,reason,ref_id,note,created_at FROM credit_ledger
        WHERE user_id=${p(1)} ORDER BY created_at DESC,id DESC LIMIT ${p(2)} OFFSET ${p(3)}`, [userId, limit, offset])
    },
    listExpiring(userId, now) {
      // PG 的整数 SUM 默认为 bigint 字符串，明确转换数字并保留 camelCase 别名。
      return db.query<ExpiringCredits>(`SELECT ${sum} AS credits,expires_at AS "expiresAt" FROM credit_grants
        WHERE user_id=${p(1)} AND remaining>0 AND expires_at>${p(2)}
        GROUP BY expires_at ORDER BY expires_at LIMIT 5`, [userId, now])
    },
    async balance(userId) {
      const row = await db.first<{ credits: number }>(`SELECT credits FROM users WHERE id=${p(1)}`, [userId])
      return row?.credits ?? null
    },
    listOrders(userId, limit, offset) {
      return db.query<OrderRow>(`SELECT * FROM orders WHERE user_id=${p(1)}
        ORDER BY created_at DESC,id DESC LIMIT ${p(2)} OFFSET ${p(3)}`, [userId, limit, offset])
    },
    findOrder(id, userId) {
      return db.first<OrderRow>(`SELECT * FROM orders WHERE id=${p(1)} AND user_id=${p(2)}`, [id, userId])
    },
    async firstSubscriptionOrderId(subscriptionId, userId) {
      const row = await db.first<{ id: string }>(`SELECT id FROM orders WHERE subscription_id=${p(1)}
        AND user_id=${p(2)} ORDER BY created_at,id LIMIT 1`, [subscriptionId, userId])
      return row?.id ?? null
    },
  }
}

/** Workers 使用 D1 原生绑定和结果，不接管账务事务。 */
export function createD1BillingQueryStore(database: D1Database): BillingQueryStore {
  return createBillingQueryStore(createD1Database(database), 'd1')
}

/** PostgreSQL 固定原生 SQL，不设置全局类型转换器。 */
export function createPostgresBillingQueryStore(connection: PostgresConnection): BillingQueryStore {
  return createBillingQueryStore(createPostgresDatabase(connection), 'postgres')
}
