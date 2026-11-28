import type { AdminAuditStore } from '../../admin-audit-store'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** 固定INSERT只追加独立审计；未知约束直接上抛，不冒充重复成功或重试外部动作。 */
function createAdminAuditStore(database: RuntimeDatabase, placeholders: string): AdminAuditStore {
  return { async append(c) {
    await database.execute(`INSERT INTO admin_audit(id,admin_user_id,action,target_type,target_id,detail,created_at)
      VALUES (${placeholders})`,
    [c.auditId, c.adminUserId, c.action, c.targetType, c.targetId, c.detail === undefined ? null : JSON.stringify(c.detail), c.now])
  } }
}

/** D1只使用原生参数绑定，不自行生成调用方的动作身份。 */
export function createD1AdminAuditStore(database: D1Database): AdminAuditStore {
  return createAdminAuditStore(createD1Database(database), '?,?,?,?,?,?,?')
}

/** PostgreSQL直接使用原生SQL占位符，不模拟D1。 */
export function createPostgresAdminAuditStore(connection: PostgresConnection): AdminAuditStore {
  return createAdminAuditStore(createPostgresDatabase(connection), '$1,$2,$3,$4,$5,$6,$7')
}
