import type { GenerationCreatePreflightStore } from '../../generations/create-preflight-store'
import type { UploadRow } from '../../types'

/** Workers独立适配，不从任何聚合模块导入PG实现。 */
export function createD1GenerationCreatePreflightStore(db: D1Database): GenerationCreatePreflightStore {
  return {
    findOwnedUpload(id, userId) {
      return db.prepare('SELECT * FROM uploads WHERE id=? AND user_id=? AND expired_at IS NULL')
        .bind(id, userId).first<UploadRow>()
    },
    async countActive(userId) {
      const row = await db.prepare("SELECT COUNT(*) AS n FROM generations WHERE user_id=? AND status IN ('queued','processing')")
        .bind(userId).first<{ n: number }>()
      return row!.n
    },
    async countSince(day) {
      const row = await db.prepare('SELECT COUNT(*) AS n FROM generations WHERE created_at>=?').bind(day).first<{ n: number }>()
      return row!.n
    },
    async rememberLocale(userId, locale) {
      await db.prepare('UPDATE users SET locale=? WHERE id=?').bind(locale, userId).run()
    },
  }
}
