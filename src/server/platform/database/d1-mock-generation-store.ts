import type { MockGenerationStore } from '../../generations/mock-generation-store'

/** 保旧owner/provider/非空meta条件，终态也允许仅更新metadata。 */
export function createD1MockGenerationStore(db: D1Database): MockGenerationStore {
  return { async armOwned(userId, generationId) {
    const result = await db.prepare(`UPDATE generations
      SET provider_meta=json_set(provider_meta,'$.mockOutcome',NULL,'$.readyAt',0)
      WHERE id=? AND user_id=? AND provider='mock' AND provider_meta IS NOT NULL`)
      .bind(generationId, userId).run()
    return result.meta.changes > 0
  } }
}
