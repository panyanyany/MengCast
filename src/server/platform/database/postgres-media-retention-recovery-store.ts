import type { MediaCleanupOperationRow } from '../../media-cleanup-store'
import type { MediaRetentionRecoveryStore } from '../../media-retention-recovery-store'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** PG原生绑定查询与条件写；仅prepared保留期候选，语句结束后才由宿主执行外部I/O。 */
export function createPostgresMediaRetentionRecoveryStore(connection: PostgresConnection, options: { userId?: string } = {}): MediaRetentionRecoveryStore {
  // 范围仅由可信宿主的认证用户传入；空串仍是范围，不能当作全局。
  const userId = options.userId
  const db = createPostgresDatabase(connection)
  return {
    async dueIds({ eligibleBefore, limit }) {
      const rows = await db.query<{ id: string }>(`SELECT id FROM media_cleanup_operations
        WHERE kind IN ('retention_upload','retention_output') AND status='prepared'
          AND (last_attempt_at IS NULL OR last_attempt_at<=$1) ${userId === undefined ? '' : 'AND source_user_id=$3'}
        ORDER BY last_attempt_at IS NOT NULL,last_attempt_at,created_at,id LIMIT $2`, [eligibleBefore, limit, ...(userId === undefined ? [] : [userId])])
      return rows.map(row => row.id)
    },
    claimAttempt({ id, now, eligibleBefore }) {
      // 单条UPDATE在行锁等待后重核全部资格，只推进attempt，不引入其它反向锁。
      return db.first<MediaCleanupOperationRow>(`UPDATE media_cleanup_operations SET last_attempt_at=$1
        WHERE id=$2 AND kind IN ('retention_upload','retention_output') AND status='prepared'
          AND (last_attempt_at IS NULL OR last_attempt_at<=$3) ${userId === undefined ? '' : 'AND source_user_id=$4'} RETURNING *`,
      [now, id, eligibleBefore, ...(userId === undefined ? [] : [userId])])
    },
  }
}
