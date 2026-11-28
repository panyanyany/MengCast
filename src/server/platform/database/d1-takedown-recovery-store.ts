import type { MediaCleanupOperationRow } from '../../media-cleanup-store'
import type { TakedownRecoveryStore } from '../../takedown-recovery-store'
import { createD1Database } from './d1'

/** D1原生条件写先推进attempt；候选不授权执行，冷却不替代业务幂等。 */
export function createD1TakedownRecoveryStore(database: Pick<D1Database, 'prepare'>): TakedownRecoveryStore {
  const db = createD1Database(database)
  return {
    async dueIds({ eligibleBefore, limit }) {
      const rows = await db.query<{ id: string }>(`SELECT id FROM media_cleanup_operations
        WHERE kind='takedown' AND status IN ('reserved','prepared')
          AND (last_attempt_at IS NULL OR last_attempt_at<=?)
        ORDER BY last_attempt_at IS NOT NULL,last_attempt_at,created_at,id LIMIT ?`, [eligibleBefore, limit])
      return rows.map(row => row.id)
    },
    claimAttempt({ id, now, eligibleBefore }) {
      // 同一语句重核全部资格；不先读取再无条件写，未知约束失败保持原异常。
      return db.first<MediaCleanupOperationRow>(`UPDATE media_cleanup_operations SET last_attempt_at=?
        WHERE id=? AND kind='takedown' AND status IN ('reserved','prepared')
          AND (last_attempt_at IS NULL OR last_attempt_at<=?) RETURNING *`, [now, id, eligibleBefore])
    },
  }
}
