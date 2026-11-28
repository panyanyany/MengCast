import type { AdminEmailQueryStore, AdminEmailSummary } from '../../admin-email-query-store'
import type { DatabaseValue } from '../contracts'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** 固定摘要字段避免泄露正文；值全绑定，搜索保持原ASCII大小写及通配政策。 */
function createAdminEmailQueryStore(database: RuntimeDatabase, dialect: 'd1' | 'postgres'): AdminEmailQueryStore {
  return {
    list({ status, q: query, limit, offset }) {
      const parameters: DatabaseValue[] = [], where: string[] = []
      const bind = (value: DatabaseValue) => { parameters.push(value); return dialect === 'd1' ? '?' : `$${parameters.length}` }
      if (status) where.push(`status=${bind(status)}`)
      const q = (query ?? '').trim().toLowerCase()
      // SQLite原LIKE对ASCII不区分大小写；PG只在这两个搜索列定点兼容。
      if (q) where.push(`(LOWER(to_email) LIKE ${bind(`%${q}%`)} OR LOWER(dedupe_key) LIKE ${bind(`%${q}%`)})`)
      const sql = `SELECT id,dedupe_key,template,to_email,locale,subject,status,attempts,next_attempt_at,provider_message_id,last_error,created_at,sent_at
        FROM email_outbox ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ${bind(limit)} OFFSET ${bind(offset)}`
      return database.query<AdminEmailSummary>(sql, parameters)
    },
  }
}
/** D1原生邮件摘要读取，不触发发送或重试。 */
export function createD1AdminEmailQueryStore(database: D1Database): AdminEmailQueryStore {
  return createAdminEmailQueryStore(createD1Database(database), 'd1')
}
/** PostgreSQL原生只读能力，不接Env或全局类型设置。 */
export function createPostgresAdminEmailQueryStore(connection: PostgresConnection): AdminEmailQueryStore {
  return createAdminEmailQueryStore(createPostgresDatabase(connection), 'postgres')
}
