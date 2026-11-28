import type { MediaCleanupOperationRow } from '../../media-cleanup-store'
import type { MediaRetentionRecoveryStore } from '../../media-retention-recovery-store'
import { createD1Database } from './d1'

/** D1原生条件写先推进attempt；仅prepared保留期候选，冷却不替代删除授权或业务幂等。 */
export function createD1MediaRetentionRecoveryStore(database: Pick<D1Database, 'prepare'>, options: { userId?: string } = {}): MediaRetentionRecoveryStore {
  // 范围仅由可信宿主的认证用户传入；空串仍是范围，不能当作全局。
  const userId = options.userId
  const db = createD1Database(database)
  return {
    async dueIds({ eligibleBefore, limit }) {
      const rows = await db.query<{ id: string }>(`SELECT id FROM media_cleanup_operations
        WHERE kind IN ('retention_upload','retention_output') AND status='prepared'
          AND (last_attempt_at IS NULL OR last_attempt_at<=?) ${userId === undefined ? '' : 'AND source_user_id=?'}
        ORDER BY last_attempt_at IS NOT NULL,last_attempt_at,created_at,id LIMIT ?`, [eligibleBefore, ...(userId === undefined ? [] : [userId]), limit])
      return rows.map(row => row.id)
    },
    claimAttempt({ id, now, eligibleBefore }) {
      // 同一语句重核全部资格；不先读取再无条件写，未知约束失败保持原异常。
      return db.first<MediaCleanupOperationRow>(`UPDATE media_cleanup_operations SET last_attempt_at=?
        WHERE id=? AND kind IN ('retention_upload','retention_output') AND status='prepared'
          AND (last_attempt_at IS NULL OR last_attempt_at<=?) ${userId === undefined ? '' : 'AND source_user_id=?'} RETURNING *`,
      [now, id, eligibleBefore, ...(userId === undefined ? [] : [userId])])
    },
  }
}
