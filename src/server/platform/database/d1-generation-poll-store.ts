import type { GenerationPollStore } from '../../generations/poll-store'
import type { GenerationRow } from '../../types'

/** 原行读取不解析meta；单UPDATE按当前任务版本复核外部pending结果。 */
export function createD1GenerationPollStore(db: D1Database): GenerationPollStore {
  return {
    read(id) {
      return db.prepare('SELECT * FROM generations WHERE id=?').bind(id).first<GenerationRow>()
    },
    async touchPending(c) {
      const result = await db.prepare(`UPDATE generations SET updated_at=?
        WHERE id=? AND user_id=? AND provider=? AND provider_request_id=?
        AND provider_request_id<>'' AND attempts=? AND status='processing'
        AND removed_at IS NULL AND expired_at IS NULL`)
        .bind(c.now, c.generationId, c.userId, c.provider, c.requestId, c.attempts).run()
      return result.meta.changes > 0
    },
  }
}
