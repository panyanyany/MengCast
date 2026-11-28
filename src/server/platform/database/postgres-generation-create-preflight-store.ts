import type { GenerationCreatePreflightStore } from '../../generations/create-preflight-store'
import type { UploadRow } from '../../types'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** PG原生参数及整数COUNT，未知错误原样传播，不提供D1兼容包装。 */
export function createPostgresGenerationCreatePreflightStore(connection: PostgresConnection): GenerationCreatePreflightStore {
  const db = createPostgresDatabase(connection)
  return {
    findOwnedUpload(id, userId) {
      return db.first<UploadRow>('SELECT * FROM uploads WHERE id=$1 AND user_id=$2 AND expired_at IS NULL', [id, userId])
    },
    async countActive(userId) {
      const row = await db.first<{ n: number }>("SELECT COUNT(*)::integer AS n FROM generations WHERE user_id=$1 AND status IN ('queued','processing')", [userId])
      return row!.n
    },
    async countSince(day) {
      const row = await db.first<{ n: number }>('SELECT COUNT(*)::integer AS n FROM generations WHERE created_at>=$1', [day])
      return row!.n
    },
    async rememberLocale(userId, locale) {
      await db.execute('UPDATE users SET locale=$1 WHERE id=$2', [locale, userId])
    },
  }
}
