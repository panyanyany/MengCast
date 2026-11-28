import type { DevEmailQueryStore, DevEmailRow } from '../../dev-email-query-store'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** 固定12列与原升序；ref是字面子串，绝不转换为LIKE通配查询。 */
function createStore(db: RuntimeDatabase, dialect: 'd1' | 'postgres'): DevEmailQueryStore {
  const to = dialect === 'd1' ? '?1' : '$1::text', ref = dialect === 'd1' ? '?2' : '$2::text'
  // SQLite lower只折叠ASCII；PG的C collation保持相同持久文本语义。
  const email = dialect === 'd1' ? 'lower(to_email)' : 'lower(to_email COLLATE "C")'
  const contains = dialect === 'd1' ? `instr(dedupe_key, ${ref})` : `strpos(dedupe_key, ${ref})`
  return { list(filters) {
    return db.query<DevEmailRow>(`SELECT id,dedupe_key,template,to_email,user_id,locale,params,subject,status,attempts,provider_message_id,last_error
      FROM email_outbox WHERE (${to} IS NULL OR ${email}=${to}) AND (${ref} IS NULL OR ${contains}>0)
      ORDER BY created_at,dedupe_key`, [filters.to, filters.ref])
  } }
}

/** 默认Workers仍使用真实D1；参数原文由绑定传入。 */
export function createD1DevEmailQueryStore(db: D1Database): DevEmailQueryStore {
  return createStore(createD1Database(db), 'd1')
}

/** PG只读连接由宿主管理，不借用管理员分页摘要或重写任意SQL。 */
export function createPostgresDevEmailQueryStore(connection: PostgresConnection): DevEmailQueryStore {
  return createStore(createPostgresDatabase(connection), 'postgres')
}
