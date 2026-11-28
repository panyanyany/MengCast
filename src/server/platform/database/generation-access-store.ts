import type { GenerationAccessStore } from '../../generations/access-store'
import type { GenerationRow, UploadRow } from '../../types'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'
import type { RuntimeDatabase } from './contracts'

/** 只为下列固定 SQL 选择原生参数标记，不接受调用方 SQL 或进行方言改写。 */
function createAccessStore(db: RuntimeDatabase, marker: '?' | '$'): GenerationAccessStore {
  const p = (index: number) => marker === '?' ? '?' : `$${index}`
  return {
    listOwned(userId, limit, offset) {
      return db.query<GenerationRow>(`SELECT * FROM generations WHERE user_id=${p(1)}
        ORDER BY created_at DESC LIMIT ${p(2)} OFFSET ${p(3)}`, [userId, limit, offset])
    },
    findOwned(id, userId) {
      return db.first<GenerationRow>(`SELECT * FROM generations WHERE id=${p(1)} AND user_id=${p(2)}`, [id, userId])
    },
    findShared(shareId) {
      return db.first<GenerationRow>(`SELECT * FROM generations WHERE share_id=${p(1)}`, [shareId])
    },
    findUpload(id) {
      return db.first<UploadRow>(`SELECT * FROM uploads WHERE id=${p(1)}`, [id])
    },
    async saveShare(c) {
      // 重复开启可换封面但保留首次时间；同一UPDATE复核持久资格，拒绝旧行授权。
      const result = await db.execute(`UPDATE generations SET share_id=${p(1)},share_poster_key=${p(2)},
        shared_at=COALESCE(shared_at,${p(3)}),updated_at=${p(4)} WHERE id=${p(5)} AND user_id=${p(6)}
        AND status='succeeded' AND removed_at IS NULL AND expired_at IS NULL
        AND output_r2_key IS NOT NULL AND output_r2_key<>''`,
      [c.shareId, c.posterKey, c.now, c.now, c.generationId, c.userId])
      return result.changes > 0
    },
    async revokeShare(c) {
      const result = await db.execute(`UPDATE generations SET share_id=NULL,share_poster_key=NULL,shared_at=NULL,
        updated_at=${p(1)} WHERE id=${p(2)} AND user_id=${p(3)}`, [c.now, c.generationId, c.userId])
      return result.changes > 0
    },
    async deleteOwned(c) {
      const result = await db.execute(`DELETE FROM generations WHERE id=${p(1)} AND user_id=${p(2)}`, [c.generationId, c.userId])
      return result.changes > 0
    },
  }
}

/** Workers原生单条执行，分享资格随写入复核；媒体副作用仍由共用服务负责。 */
export function createD1GenerationAccessStore(db: D1Database): GenerationAccessStore {
  return createAccessStore(createD1Database(db), '?')
}

/** PG 使用原生参数和连接，数据库错误不捕获、不改写。 */
export function createPostgresGenerationAccessStore(connection: PostgresConnection): GenerationAccessStore {
  return createAccessStore(createPostgresDatabase(connection), '$')
}
