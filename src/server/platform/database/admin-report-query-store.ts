import type { AdminReportQueryStore, AdminOrderExportQueryStore, AdminOrderExportRow } from '../../admin-report-query-store'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

type Revenue = { key: string; currency: string; orders: unknown; cents: unknown; refunded_cents: unknown }
type Count = { key: string; n: unknown }
const currency = 'COALESCE(paid_currency,currency)'
const net = 'COALESCE(paid_amount_cents,amount_cents)-refunded_amount_cents'
const paid = "status IN ('paid','refunded')"

/** 十类普通查询保留原窗口和展示上限，不宣称它们处于同一财务快照。 */
function createAdminReportQueryStore(database: RuntimeDatabase, parameter: string): AdminReportQueryStore {
  return { async readReport(since, sinceDay) {
    // 分组列只来自下面固定调用；所有时间值使用原生绑定，调用方不能传SQL片段。
    const grouped = (column: string) => database.query<Revenue>(`SELECT ${column} AS key,${currency} AS currency,COUNT(*) AS orders,
      SUM(${net}) AS cents,SUM(refunded_amount_cents) AS refunded_cents FROM orders
      WHERE ${paid} AND paid_at>=${parameter} GROUP BY 1,2 ORDER BY cents DESC LIMIT 50`, [since])
    const daily = await database.query<{ day: string; currency: string; orders: unknown; cents: unknown }>(`SELECT substr(paid_at,1,10) AS day,
      ${currency} AS currency,COUNT(*) AS orders,SUM(${net}) AS cents FROM orders
      WHERE ${paid} AND paid_at>=${parameter} GROUP BY 1,2 ORDER BY 1`, [since])
    const bySource = await grouped("COALESCE(source,'unknown') || ' / ' || COALESCE(medium,'unknown')")
    const byCountry = await grouped("COALESCE(country,'unknown')")
    const byProvider = await grouped('provider')
    const byPackage = await grouped('package_id')
    const visits = await database.first<{ n: unknown }>(`SELECT COALESCE(SUM(visits),0) AS n FROM visit_stats WHERE day>=${parameter}`, [sinceDay])
    const visitsBySource = await database.query<Count>(`SELECT source || ' / ' || medium AS key,SUM(visits) AS n
      FROM visit_stats WHERE day>=${parameter} GROUP BY 1 ORDER BY n DESC LIMIT 50`, [sinceDay])
    const signupsBySource = await database.query<Count>(`SELECT COALESCE(signup_source,'unknown') || ' / ' || COALESCE(signup_medium,'unknown') AS key,COUNT(*) AS n
      FROM users WHERE created_at>=${parameter} GROUP BY 1 ORDER BY n DESC LIMIT 50`, [since])
    // 注册队列按用户去重；子订单和生成不另套日期窗口，CASE兼容PG布尔类型。
    const funnel = await database.first<{ signups: unknown; checkout: unknown; paid: unknown; generated: unknown }>(`SELECT COUNT(*) AS signups,
      SUM(CASE WHEN EXISTS(SELECT 1 FROM orders o WHERE o.user_id=u.id) THEN 1 ELSE 0 END) AS checkout,
      SUM(CASE WHEN EXISTS(SELECT 1 FROM orders o WHERE o.user_id=u.id AND o.status IN ('paid','refunded')) THEN 1 ELSE 0 END) AS paid,
      SUM(CASE WHEN EXISTS(SELECT 1 FROM generations g WHERE g.user_id=u.id) THEN 1 ELSE 0 END) AS generated
      FROM users u WHERE u.created_at>=${parameter}`, [since])
    const refunds = await database.query<{ currency: string; gross_cents: unknown; refunded_cents: unknown; refunded_orders: unknown; orders: unknown }>(`SELECT ${currency} AS currency,
      SUM(COALESCE(paid_amount_cents,amount_cents)) AS gross_cents,SUM(refunded_amount_cents) AS refunded_cents,
      SUM(CASE WHEN refunded_amount_cents>0 THEN 1 ELSE 0 END) AS refunded_orders,COUNT(*) AS orders
      FROM orders WHERE ${paid} AND paid_at>=${parameter} GROUP BY 1`, [since])
    // PG的int8/numeric仅在具体聚合响应处转换；空SUM为零，不修改全局parser。
    const revenueRows = (rows: Revenue[]) => rows.map(row => ({ ...row, orders: Number(row.orders), cents: Number(row.cents), refunded_cents: Number(row.refunded_cents) }))
    const countRows = (rows: Count[]) => rows.map(row => ({ ...row, n: Number(row.n) }))
    return {
      daily: daily.map(row => ({ ...row, orders: Number(row.orders), cents: Number(row.cents) })),
      bySource: revenueRows(bySource), byCountry: revenueRows(byCountry), byProvider: revenueRows(byProvider), byPackage: revenueRows(byPackage),
      visits: Number(visits!.n), visitsBySource: countRows(visitsBySource), signupsBySource: countRows(signupsBySource),
      funnel: { signups: Number(funnel!.signups), checkout: Number(funnel!.checkout), paid: Number(funnel!.paid), generated: Number(funnel!.generated) },
      refunds: refunds.map(row => ({ ...row, gross_cents: Number(row.gross_cents), refunded_cents: Number(row.refunded_cents), refunded_orders: Number(row.refunded_orders), orders: Number(row.orders) })),
    }
  } }
}
/** D1原生聚合只负责读取，不承载HTTP或CSV业务。 */
export function createD1AdminReportQueryStore(database: D1Database): AdminReportQueryStore {
  return createAdminReportQueryStore(createD1Database(database), '?')
}
/** PostgreSQL原生查询，不接Env或调整全局驱动解析。 */
export function createPostgresAdminReportQueryStore(connection: PostgresConnection): AdminReportQueryStore {
  return createAdminReportQueryStore(createPostgresDatabase(connection), '$1')
}

/** 固定原21列与INNER JOIN；导出按创建时间而非付款时间筛选。 */
function createAdminOrderExportQueryStore(database: RuntimeDatabase, parameter: string): AdminOrderExportQueryStore {
  return { listOrders(since) {
    return database.query<AdminOrderExportRow>(`SELECT o.id,u.email,o.provider,o.package_id,o.credits,o.amount_cents,o.currency,o.status,
      o.paid_amount_cents,o.paid_currency,o.refunded_amount_cents,o.refunded_credits,
      o.source,o.medium,o.campaign,o.country,o.device,o.provider_payment_id,o.created_at,o.paid_at,o.refunded_at
      FROM orders o JOIN users u ON u.id=o.user_id WHERE o.created_at>=${parameter} ORDER BY o.created_at DESC LIMIT 10000`, [since])
  } }
}
/** D1只返回原生数字、NULL和文本，不负责CSV转义。 */
export function createD1AdminOrderExportQueryStore(database: D1Database): AdminOrderExportQueryStore {
  return createAdminOrderExportQueryStore(createD1Database(database), '?')
}
/** PG独立入口只绑定窗口值，不读取Env或格式化响应。 */
export function createPostgresAdminOrderExportQueryStore(connection: PostgresConnection): AdminOrderExportQueryStore {
  return createAdminOrderExportQueryStore(createPostgresDatabase(connection), '$1')
}
