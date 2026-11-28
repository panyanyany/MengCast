import type { MediaCleanupOperationRow, MediaCleanupQueryStore, MediaCleanupTargetRow } from '../../media-cleanup-store'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** 普通读取不认领计划；prepared目标不可变由后续捕获事务保证。 */
function createMediaCleanupQueryStore(database: RuntimeDatabase, marker: '?' | '$1'): MediaCleanupQueryStore {
  return {
    findOperation: (id) => database.first<MediaCleanupOperationRow>(
      `SELECT * FROM media_cleanup_operations WHERE id=${marker}`, [id]),
    findByReport: (reportId) => database.first<MediaCleanupOperationRow>(
      `SELECT * FROM media_cleanup_operations WHERE report_id=${marker}`, [reportId]),
    listTargets: (operationId) => database.query<MediaCleanupTargetRow>(
      `SELECT * FROM media_cleanup_targets WHERE operation_id=${marker} ORDER BY kind,target_id`, [operationId]),
  }
}

/** 使用D1原生绑定读取持久快照，不装配清理执行能力。 */
export function createD1MediaCleanupQueryStore(database: D1Database): MediaCleanupQueryStore {
  return createMediaCleanupQueryStore(createD1Database(database), '?')
}

/** 使用PostgreSQL自身参数绑定，保留驱动返回的原始字段值。 */
export function createPostgresMediaCleanupQueryStore(connection: PostgresConnection): MediaCleanupQueryStore {
  return createMediaCleanupQueryStore(createPostgresDatabase(connection), '$1')
}
