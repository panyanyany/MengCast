import type { AdminTakedownQueryStore, AdminTakedownRow } from '../../admin-takedown-query-store'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** 关联缺失仍保留举报；排序列只选内部白名单，外部筛选与分页始终绑定。 */
function createAdminTakedownQueryStore(database: RuntimeDatabase, dialect: 'd1' | 'postgres'): AdminTakedownQueryStore {
  const parameter = (index: number) => dialect === 'd1' ? '?' : `$${index}`
  return {
    list({ status, limit, offset }) {
      return database.query<AdminTakedownRow>(`SELECT t.*,g.status AS generation_status,g.removed_at AS generation_removed_at,
        CASE WHEN g.output_r2_key IS NOT NULL THEN 1 ELSE 0 END AS has_output,u.email AS owner_email
        FROM takedown_requests t LEFT JOIN generations g ON g.id=t.generation_id LEFT JOIN users u ON u.id=g.user_id
        WHERE t.status=${parameter(1)} ORDER BY ${status === 'open' ? 't.due_at ASC' : 't.created_at DESC'}
        LIMIT ${parameter(2)} OFFSET ${parameter(3)}`, [status, limit, offset])
    },
  }
}
/** D1只读列表能力，不包含举报处理动作。 */
export function createD1AdminTakedownQueryStore(database: D1Database): AdminTakedownQueryStore {
  return createAdminTakedownQueryStore(createD1Database(database), 'd1')
}
/** PostgreSQL原生查询能力，不伪装D1或依赖Env。 */
export function createPostgresAdminTakedownQueryStore(connection: PostgresConnection): AdminTakedownQueryStore {
  return createAdminTakedownQueryStore(createPostgresDatabase(connection), 'postgres')
}
