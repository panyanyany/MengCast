import type { AdminStatsStore } from '../../admin-stats-store'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

type RawRevenue = { currency: string; orders: unknown; cents: unknown; refunded_cents: unknown }
const netRevenue = `COALESCE(paid_currency,currency) AS currency,
  SUM(CASE WHEN status='paid' THEN 1 ELSE 0 END) AS orders,
  SUM(COALESCE(paid_amount_cents,amount_cents)-refunded_amount_cents) AS cents,
  SUM(refunded_amount_cents) AS refunded_cents`

/** 十二项普通只读查询保留既有业务口径；它们不构成同一财务快照。 */
function createAdminStatsStore(database: RuntimeDatabase, parameter: string): AdminStatsStore {
  return { async readStats({ since7d, since30d, now }) {
    const [users, newUsers, revenue, revenue30d, generations, outstanding, messages, events, takedowns, emails, cost, perCredit] = await Promise.all([
      database.first<{ n: unknown }>("SELECT COUNT(*) AS n FROM users WHERE status!='deleted'"),
      database.first<{ n: unknown }>(`SELECT COUNT(*) AS n FROM users WHERE created_at>=${parameter}`, [since7d]),
      database.query<RawRevenue>(`SELECT ${netRevenue} FROM orders WHERE status IN ('paid','refunded') GROUP BY 1`),
      database.query<RawRevenue>(`SELECT ${netRevenue} FROM orders WHERE status IN ('paid','refunded') AND paid_at>=${parameter} GROUP BY 1`, [since30d]),
      database.query<{ status: string; n: unknown }>('SELECT status,COUNT(*) AS n FROM generations GROUP BY status'),
      database.first<{ n: unknown }>('SELECT COALESCE(SUM(credits),0) AS n FROM users'),
      database.first<{ n: unknown }>("SELECT COUNT(*) AS n FROM contact_messages WHERE status='open'"),
      database.first<{ n: unknown }>(`SELECT COUNT(*) AS n FROM payment_events e WHERE e.status IN ('failed','orphan')
        OR (e.status='mismatch' AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.id=e.order_id AND o.status IN ('paid','refunded')))`),
      database.first<{ n: unknown; overdue: unknown }>(`SELECT COUNT(*) AS n,COALESCE(SUM(CASE WHEN due_at<${parameter} THEN 1 ELSE 0 END),0) AS overdue FROM takedown_requests WHERE status='open'`, [now]),
      database.first<{ n: unknown }>("SELECT COUNT(*) AS n FROM email_outbox WHERE status='failed'"),
      database.first<{ videos: unknown; cost_cents: unknown; credits: unknown }>(`SELECT COUNT(provider_cost_cents) AS videos,
        COALESCE(SUM(provider_cost_cents),0) AS cost_cents,
        COALESCE(SUM(CASE WHEN status='succeeded' AND refunded=0 THEN credits_cost ELSE 0 END),0) AS credits
        FROM generations WHERE completed_at>=${parameter}`, [since30d]),
      database.first<{ cents: unknown; credits: unknown }>(`SELECT SUM(COALESCE(paid_amount_cents,amount_cents)-refunded_amount_cents) AS cents,
        SUM(credits-refunded_credits) AS credits FROM orders WHERE status='paid' AND COALESCE(paid_currency,currency)='USD'`),
    ])
    // PG聚合返回int8/numeric文本；只在这个具体响应边界转换，不修改全局驱动。
    const revenueRows = (rows: RawRevenue[]) => rows.map(row => ({ currency: row.currency, orders: Number(row.orders), cents: Number(row.cents), refunded_cents: Number(row.refunded_cents) }))
    return { users: Number(users!.n), newUsers7d: Number(newUsers!.n), revenue: revenueRows(revenue), revenue30d: revenueRows(revenue30d),
      generations: generations.map(row => ({ status: row.status, n: Number(row.n) })), outstandingCredits: Number(outstanding!.n),
      openMessages: Number(messages!.n), failedPaymentEvents: Number(events!.n), openTakedowns: Number(takedowns!.n), overdueTakedowns: Number(takedowns!.overdue),
      failedEmails: Number(emails!.n), generationCost30d: { videos: Number(cost!.videos), costCents: Number(cost!.cost_cents), creditsUsed: Number(cost!.credits) },
      revenuePerCreditCents: Number(perCredit!.credits) ? Number(perCredit!.cents) / Number(perCredit!.credits) : null }
  } }
}
/** D1使用原生绑定。 */
export function createD1AdminStatsStore(database: D1Database): AdminStatsStore {
  return createAdminStatsStore(createD1Database(database), '?')
}
/** PostgreSQL直接聚合，不修改全局类型解析器。 */
export function createPostgresAdminStatsStore(connection: PostgresConnection): AdminStatsStore {
  return createAdminStatsStore(createPostgresDatabase(connection), '$1')
}
