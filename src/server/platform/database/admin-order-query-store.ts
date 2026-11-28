import type { OrderRow } from '../../types'
import type { AdminOrderDetail, AdminOrderListRow, AdminOrderQueryStore } from '../../admin-order-query-store'
import type { DatabaseValue } from '../contracts'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** 固定后台查询SQL保留跨用户范围，只绑定外部筛选值，不接受动态排序标识符。 */
function createAdminOrderQueryStore(database: RuntimeDatabase, dialect: 'd1' | 'postgres'): AdminOrderQueryStore {
  return {
    // 写入口预检只依赖订单表，不能因无关时间线表故障而不可用。
    findOrder(orderId) {
      return database.first<OrderRow>(`SELECT * FROM orders WHERE id=${dialect === 'd1' ? '?' : '$1'}`, [orderId])
    },
    listOrders({ status, provider, q: query, limit, offset }) {
      const parameters: DatabaseValue[] = []
      const bind = (value: DatabaseValue) => {
        parameters.push(value)
        return dialect === 'd1' ? '?' : `$${parameters.length}`
      }
      const where: string[] = []
      if (status) where.push(`o.status=${bind(status)}`)
      if (provider) where.push(`o.provider=${bind(provider)}`)
      const q = (query ?? '').trim()
      // 邮箱保持既有大小写不敏感的LIKE行为；支付商标识与订单号仍精确匹配。
      if (q) where.push(`(o.id=${bind(q)} OR LOWER(u.email) LIKE ${bind(`%${q.toLowerCase()}%`)} OR o.provider_payment_id=${bind(q)} OR o.provider_order_id=${bind(q)})`)
      return database.query<AdminOrderListRow>(`SELECT o.*,u.email AS user_email FROM orders o JOIN users u ON u.id=o.user_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY o.created_at DESC LIMIT ${bind(limit)} OFFSET ${bind(offset)}`, parameters)
    },
    async findOrderDetail(orderId) {
      const parameter = dialect === 'd1' ? '?' : '$1'
      const order = await database.first<AdminOrderDetail['order']>(`SELECT o.*,u.email AS user_email,u.credits AS user_credits
        FROM orders o JOIN users u ON u.id=o.user_id WHERE o.id=${parameter}`, [orderId])
      if (!order) return null
      // 明确列摘要字段，禁止支付商payload和邮件params经后台响应泄露。
      const [events, ledger, audit, emails] = await Promise.all([
        database.query<AdminOrderDetail['events'][number]>(`SELECT id,provider,event_id,event_type,status,error,created_at
          FROM payment_events WHERE order_id=${parameter} ORDER BY created_at`, [orderId]),
        database.query<AdminOrderDetail['ledger'][number]>(`SELECT id,delta,reason,note,created_at FROM credit_ledger WHERE ref_id=${parameter} ORDER BY created_at`, [orderId]),
        database.query<AdminOrderDetail['audit'][number]>(`SELECT a.id,a.action,a.detail,a.created_at,u.email AS admin_email
          FROM admin_audit a LEFT JOIN users u ON u.id=a.admin_user_id WHERE a.target_type='order' AND a.target_id=${parameter} ORDER BY a.created_at`, [orderId]),
        database.query<AdminOrderDetail['emails'][number]>(`SELECT id,template,to_email,status,last_error,created_at,sent_at
          FROM email_outbox WHERE dedupe_key LIKE ${parameter} ORDER BY created_at`, [`%:${orderId}`]),
      ])
      return { order, events, ledger, audit, emails }
    },
  }
}

/** D1适配保留原生绑定、结果与未知错误。 */
export function createD1AdminOrderQueryStore(database: D1Database): AdminOrderQueryStore {
  return createAdminOrderQueryStore(createD1Database(database), 'd1')
}

/** PostgreSQL使用原生占位符，不模拟D1或改全局类型解析器。 */
export function createPostgresAdminOrderQueryStore(connection: PostgresConnection): AdminOrderQueryStore {
  return createAdminOrderQueryStore(createPostgresDatabase(connection), 'postgres')
}
