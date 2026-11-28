import type { AdminUserDetail, AdminUserQueryStore } from '../../admin-user-query-store'
import type { UserRow } from '../../types'
import type { DatabaseValue } from '../contracts'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** 后台用户查询只拼接受控固定条件及排序，所有外部值使用原生绑定。 */
function createAdminUserQueryStore(database: RuntimeDatabase, dialect: 'd1' | 'postgres'): AdminUserQueryStore {
  const count = dialect === 'postgres' ? 'COUNT(*)::integer' : 'COUNT(*)'
  const paidOrders = `(SELECT ${count} FROM orders o WHERE o.user_id=u.id AND o.status IN ('paid','refunded'))`
  return {
    async findUserDetail(userId) {
      const parameter = dialect === 'd1' ? '?' : '$1'
      const user = await database.first<UserRow>(`SELECT * FROM users WHERE id=${parameter}`, [userId])
      if (!user) return null
      // 展示列表各自限额；汇总读取全量业务行，不承诺跨查询的财务事务快照。
      const [orders, ledger, grants, generations, spend, generationStats, audit, subscriptions] = await Promise.all([
        database.query<AdminUserDetail['orders'][number]>(`SELECT * FROM orders WHERE user_id=${parameter} ORDER BY created_at DESC LIMIT 50`, [userId]),
        database.query<AdminUserDetail['ledger'][number]>(`SELECT * FROM credit_ledger WHERE user_id=${parameter} ORDER BY created_at DESC LIMIT 100`, [userId]),
        database.query<AdminUserDetail['grants'][number]>(`SELECT id,source,ref_id,amount,remaining,expires_at,created_at FROM credit_grants
          WHERE user_id=${parameter} AND remaining>0 ORDER BY expires_at IS NULL,expires_at,created_at,id LIMIT 50`, [userId]),
        database.query<AdminUserDetail['generations'][number]>(`SELECT * FROM generations WHERE user_id=${parameter} ORDER BY created_at DESC LIMIT 50`, [userId]),
        // PostgreSQL聚合值定点转数字，避免全局parser改动或32位整数截断。
        database.query<AdminUserDetail['spend'][number]>(`SELECT COALESCE(paid_currency,currency) AS currency,${count} AS orders,
          CAST(SUM(COALESCE(paid_amount_cents,amount_cents)) AS DOUBLE PRECISION) AS paid_cents,
          CAST(SUM(refunded_amount_cents) AS DOUBLE PRECISION) AS refunded_cents FROM orders
          WHERE user_id=${parameter} AND status IN ('paid','refunded') GROUP BY 1`, [userId]),
        database.query<AdminUserDetail['generationStats'][number]>(`SELECT status,${count} AS n,CAST(SUM(credits_cost) AS DOUBLE PRECISION) AS credits
          FROM generations WHERE user_id=${parameter} GROUP BY status`, [userId]),
        database.query<AdminUserDetail['audit'][number]>(`SELECT a.id,a.action,a.detail,a.created_at,u.email AS admin_email
          FROM admin_audit a LEFT JOIN users u ON u.id=a.admin_user_id WHERE a.target_type='user' AND a.target_id=${parameter}
          ORDER BY a.created_at DESC LIMIT 50`, [userId]),
        database.query<AdminUserDetail['subscriptions'][number]>(`SELECT * FROM subscriptions WHERE user_id=${parameter} ORDER BY created_at DESC LIMIT 10`, [userId]),
      ])
      return { user, orders, ledger, grants, generations, spend, generationStats, audit, subscriptions }
    },
    listUsers({ q: query, status, role, paying, sort, limit, offset }) {
      const parameters: DatabaseValue[] = []
      const bind = (value: DatabaseValue) => {
        parameters.push(value)
        return dialect === 'd1' ? '?' : `$${parameters.length}`
      }
      const where: string[] = []
      const q = (query ?? '').trim().toLowerCase()
      // 保留LIKE的%/_通配符；小写邮箱比较兼容D1既有大小写查询行为。
      if (q) where.push(`(LOWER(u.email) LIKE ${bind(`%${q}%`)} OR u.id=${bind(q)})`)
      if (status) where.push(`u.status=${bind(status)}`)
      if (role) where.push(`u.role=${bind(role)}`)
      if (paying === '1') where.push(`${paidOrders}>0`)
      const order = sort === 'login' ? 'u.last_login_at IS NULL,u.last_login_at DESC'
        : sort === 'credits' ? 'u.credits DESC,u.created_at DESC' : 'u.created_at DESC'
      return database.query<UserRow & { paid_orders: number }>(`SELECT u.*,${paidOrders} AS paid_orders FROM users u
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${order} LIMIT ${bind(limit)} OFFSET ${bind(offset)}`, parameters)
    },
  }
}

/** D1保留原生结果及错误，不承担HTTP参数解析。 */
export function createD1AdminUserQueryStore(database: D1Database): AdminUserQueryStore {
  return createAdminUserQueryStore(createD1Database(database), 'd1')
}

/** PostgreSQL使用原生固定SQL，不模拟D1绑定。 */
export function createPostgresAdminUserQueryStore(connection: PostgresConnection): AdminUserQueryStore {
  return createAdminUserQueryStore(createPostgresDatabase(connection), 'postgres')
}
