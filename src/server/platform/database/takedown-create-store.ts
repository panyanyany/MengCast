import type { TakedownCreateStore } from '../../takedown-create-store'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** 固定字段与open状态原生写入；未知约束原抛，不添加存在性检查或外部副作用。 */
function createTakedownCreateStore(database: RuntimeDatabase, markers: string, shareMarker: string): TakedownCreateStore {
  return {
    async insert(c) {
      await database.execute(`INSERT INTO takedown_requests(id,reporter_name,reporter_email,reporter_user_id,content_ref,generation_id,
        reason,details,is_depicted,due_at,locale,created_at,signature,status) VALUES (${markers},'open')`,
      [c.id,c.reporterName,c.reporterEmail,c.reporterUserId,c.contentRef,c.generationId,c.reason,c.details,c.isDepicted ? 1 : 0,c.dueAt,c.locale,c.createdAt,c.signature])
    },
    // 保持原分享定位规则，不按生成状态、到期或下架时间额外过滤。
    async generationIdByShareId(shareId) {
      const row = await database.first<{ id: string }>(`SELECT id FROM generations WHERE share_id=${shareMarker}`, [shareId])
      return row?.id ?? null
    },
  }
}
/** D1单次绑定INSERT/SELECT；事务外不触发通知或媒体清理。 */
export function createD1TakedownCreateStore(database: D1Database): TakedownCreateStore {
  return createTakedownCreateStore(createD1Database(database), '?,?,?,?,?,?,?,?,?,?,?,?,?', '?')
}
/** PG直接使用原生占位符和连接，不接受Env或伪造D1。 */
export function createPostgresTakedownCreateStore(connection: PostgresConnection): TakedownCreateStore {
  return createTakedownCreateStore(createPostgresDatabase(connection), '$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13', '$1')
}
