import type { MediaCleanupOperationRow } from '../../media-cleanup-store'
import type { TakedownRecoveryStore } from '../../takedown-recovery-store'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** PG原生绑定查询与条件写；认领语句完成后再由宿主执行外部I/O。 */
export function createPostgresTakedownRecoveryStore(connection: PostgresConnection): TakedownRecoveryStore {
  const db = createPostgresDatabase(connection)
  return {
    async dueIds({ eligibleBefore, limit }) {
      const rows = await db.query<{ id: string }>(`SELECT id FROM media_cleanup_operations
        WHERE kind='takedown' AND status IN ('reserved','prepared')
          AND (last_attempt_at IS NULL OR last_attempt_at<=$1)
        ORDER BY last_attempt_at IS NOT NULL,last_attempt_at,created_at,id LIMIT $2`, [eligibleBefore, limit])
      return rows.map(row => row.id)
    },
    claimAttempt({ id, now, eligibleBefore }) {
      // 单条UPDATE在行锁等待后重核全部资格，只推进attempt，不引入其它反向锁。
      return db.first<MediaCleanupOperationRow>(`UPDATE media_cleanup_operations SET last_attempt_at=$1
        WHERE id=$2 AND kind='takedown' AND status IN ('reserved','prepared')
          AND (last_attempt_at IS NULL OR last_attempt_at<=$3) RETURNING *`, [now, id, eligibleBefore])
    },
  }
}
