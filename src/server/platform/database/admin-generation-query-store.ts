import type { AdminGenerationQueryStore, AdminGenerationRow } from '../../admin-generation-query-store'
import type { DatabaseValue } from '../contracts'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** 固定排序与列范围，外部筛选只绑定为值；不套用本人任务访问策略。 */
function createAdminGenerationQueryStore(database: RuntimeDatabase, dialect: 'd1' | 'postgres'): AdminGenerationQueryStore {
  return {
    async list({ status, q: query, limit, offset }) {
      const parameters: DatabaseValue[] = []
      const bind = (value: DatabaseValue) => { parameters.push(value); return dialect === 'd1' ? '?' : `$${parameters.length}` }
      const where: string[] = []
      if (status) where.push(`g.status=${bind(status)}`)
      const q = (query ?? '').trim()
      if (q) where.push(`(g.id=${bind(q)} OR g.provider_request_id=${bind(q)} OR LOWER(u.email) LIKE ${bind(`%${q.toLowerCase()}%`)})`)
      // 普通多读不承诺财务快照；后台保留g.*供排障，HTTP负责限制管理员访问。
      const [generations, ratio] = await Promise.all([
        database.query<AdminGenerationRow>(`SELECT g.*,u.email AS user_email FROM generations g JOIN users u ON u.id=g.user_id
          ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY g.created_at DESC LIMIT ${bind(limit)} OFFSET ${bind(offset)}`, parameters),
        database.first<{ cents: unknown; credits: unknown }>(`SELECT SUM(COALESCE(paid_amount_cents,amount_cents)-refunded_amount_cents) AS cents,
          SUM(credits-refunded_credits) AS credits FROM orders WHERE status='paid' AND COALESCE(paid_currency,currency)='USD'`),
      ])
      // 只转换这个具体聚合，保留全局PG驱动类型设置和零收入语义。
      return { generations, revenuePerCreditCents: Number(ratio!.credits) ? Number(ratio!.cents) / Number(ratio!.credits) : null }
    },
    async findOutputKey(generationId) {
      const row = await database.first<{ output_r2_key: string | null }>(`SELECT output_r2_key FROM generations WHERE id=${dialect === 'd1' ? '?' : '$1'}`, [generationId])
      return row?.output_r2_key ?? null
    },
  }
}
/** D1原生只读能力，不接受媒体对象或环境。 */
export function createD1AdminGenerationQueryStore(database: D1Database): AdminGenerationQueryStore {
  return createAdminGenerationQueryStore(createD1Database(database), 'd1')
}
/** PostgreSQL不模拟D1，也不修改全局类型解析器。 */
export function createPostgresAdminGenerationQueryStore(connection: PostgresConnection): AdminGenerationQueryStore {
  return createAdminGenerationQueryStore(createPostgresDatabase(connection), 'postgres')
}
