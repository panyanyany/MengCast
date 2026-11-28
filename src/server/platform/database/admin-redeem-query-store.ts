import type { AdminRedeemQueryStore, AdminRedeemRow, AdminRedeemExportRow } from '../../admin-redeem-store'
import type { DatabaseValue } from '../contracts'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** 固定排序与列范围；只绑定外部值，不承担显示格式和CSV转义。 */
function createAdminRedeemQueryStore(database: RuntimeDatabase, dialect: 'd1' | 'postgres'): AdminRedeemQueryStore {
  const marker = (index: number) => dialect === 'd1' ? '?' : `$${index}`
  return {
    list({ batch, q: query, limit, offset }) {
      const parameters: DatabaseValue[] = [], where: string[] = []
      const bind = (value: DatabaseValue) => { parameters.push(value); return marker(parameters.length) }
      if (batch) where.push(`batch_id=${bind(batch)}`)
      const q = (query ?? '').replace(/[\s-]/g, '').toUpperCase()
      // note保持原ASCII大小写不敏感，保留调用者LIKE通配，不复用code规范去掉备注空格。
      if (q) where.push(`(code LIKE ${bind(`%${q}%`)} OR LOWER(note) LIKE ${bind(`%${query!.trim().toLowerCase()}%`)})`)
      const sql = `SELECT * FROM redeem_codes ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY created_at DESC,code LIMIT ${bind(limit)} OFFSET ${bind(offset)}`
      return database.query<AdminRedeemRow>(sql, parameters)
    },
    exportBatch(batch) {
      return database.query<AdminRedeemExportRow>(`SELECT code,batch_id,credits,max_uses,used_count,credit_valid_days,expires_at,note,disabled_at,created_at
        FROM redeem_codes ${batch ? `WHERE batch_id=${marker(1)}` : ''} ORDER BY created_at DESC,code LIMIT 10000`, batch ? [batch] : [])
    },
  }
}
/** D1原生后台兑换码只读能力，不处理用户兑换。 */
export function createD1AdminRedeemQueryStore(database: D1Database): AdminRedeemQueryStore {
  return createAdminRedeemQueryStore(createD1Database(database), 'd1')
}
/** PostgreSQL原生只读，不接Env或CSV响应。 */
export function createPostgresAdminRedeemQueryStore(connection: PostgresConnection): AdminRedeemQueryStore {
  return createAdminRedeemQueryStore(createPostgresDatabase(connection), 'postgres')
}
