import type { ContactMessageStore } from '../../contact-message-store'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** 单行原生绑定，状态固定open；未知约束与依赖错误原样交给业务边界。 */
function createContactMessageStore(database: RuntimeDatabase, markers: string): ContactMessageStore {
  return { async insert({ id, userId, email, topic, message, createdAt }) {
    await database.execute(`INSERT INTO contact_messages(id,user_id,email,topic,message,created_at,status)
      VALUES (${markers},'open')`, [id, userId, email, topic, message, createdAt])
  } }
}
/** D1仅持久化已校验留言，不混入通知或验证码消费。 */
export function createD1ContactMessageStore(database: D1Database): ContactMessageStore {
  return createContactMessageStore(createD1Database(database), '?,?,?,?,?,?')
}
/** PG仅使用原生参数，不接受Env或事务外通知实现。 */
export function createPostgresContactMessageStore(connection: PostgresConnection): ContactMessageStore {
  return createContactMessageStore(createPostgresDatabase(connection), '$1,$2,$3,$4,$5,$6')
}
