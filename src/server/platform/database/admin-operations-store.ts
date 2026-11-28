import type { AdminOperationsStore, AdminMessageRow, AdminPaymentEventSummary, AdminAuditEntry, AdminMessageStateStore } from '../../admin-operations-store'
import type { PoolClient } from 'pg'
import { withPostgresTransaction } from './postgres-transactions'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** 固定列和排序；筛选值及分页只绑定参数，不新增状态枚举拒绝政策。 */
function createAdminOperationsStore(database: RuntimeDatabase, dialect: 'd1' | 'postgres'): AdminOperationsStore {
  const parameter = (index: number) => dialect === 'd1' ? '?' : `$${index}`
  return {
    listMessages({ status, limit, offset }) {
      return database.query<AdminMessageRow>(`SELECT * FROM contact_messages WHERE status=${parameter(1)}
        ORDER BY created_at DESC LIMIT ${parameter(2)} OFFSET ${parameter(3)}`, [status, limit, offset])
    },
    listPaymentEvents({ status, limit, offset }) {
      const count = status ? 1 : 0
      // 明确摘要字段，原始支付商payload不能经后台列表泄露。
      return database.query<AdminPaymentEventSummary>(`SELECT id,provider,event_id,event_type,order_id,status,error,created_at FROM payment_events
        ${status ? `WHERE status=${parameter(1)}` : ''} ORDER BY created_at DESC LIMIT ${parameter(count + 1)} OFFSET ${parameter(count + 2)}`,
      [...(status ? [status] : []), limit, offset])
    },
    listAudit({ limit, offset }) {
      // 管理员软删除仍保留原email；只有物理缺行才由LEFT JOIN返回null。
      return database.query<AdminAuditEntry>(`SELECT a.*,u.email AS admin_email FROM admin_audit a LEFT JOIN users u ON u.id=a.admin_user_id
        ORDER BY a.created_at DESC LIMIT ${parameter(1)} OFFSET ${parameter(2)}`, [limit, offset])
    },
  }
}
/** D1普通读取使用原生绑定和结果。 */
export function createD1AdminOperationsStore(database: D1Database): AdminOperationsStore {
  return createAdminOperationsStore(createD1Database(database), 'd1')
}
/** PostgreSQL原生查询，不模拟D1或改动全局类型解析器。 */
export function createPostgresAdminOperationsStore(connection: PostgresConnection): AdminOperationsStore {
  return createAdminOperationsStore(createPostgresDatabase(connection), 'postgres')
}

/** 留言状态和动作审计必须同批提交；目标缺失仍保留动作审计。 */
export function createD1AdminMessageStateStore(database: D1Database): AdminMessageStateStore {
  return {
    async setStatus(command) {
      await database.batch([
        database.prepare('UPDATE contact_messages SET status=? WHERE id=?').bind(command.status, command.messageId),
        database.prepare(`INSERT INTO admin_audit(id,admin_user_id,action,target_type,target_id,detail,created_at)
          VALUES (?,?,'message.status','message',?,?,?)`)
          .bind(command.auditId, command.adminUserId, command.messageId, JSON.stringify({ status: command.status }), command.now),
      ])
    },
  }
}
/** 专用连接同事务；UPDATE行锁串行化存在目标，未知错误原样回滚。 */
export function createPostgresAdminMessageStateStore(pool: { connect(): Promise<PoolClient> }): AdminMessageStateStore {
  return {
    setStatus(command) {
      return withPostgresTransaction(pool, async database => {
        await database.execute('UPDATE contact_messages SET status=$1 WHERE id=$2', [command.status, command.messageId])
        await database.execute(`INSERT INTO admin_audit(id,admin_user_id,action,target_type,target_id,detail,created_at)
          VALUES ($1,$2,'message.status','message',$3,$4,$5)`,
        [command.auditId, command.adminUserId, command.messageId, JSON.stringify({ status: command.status }), command.now])
      })
    },
  }
}
