import type { PoolClient } from 'pg'
import type { MediaCleanupFinishStore, MediaCleanupOperationRow } from '../../media-cleanup-store'
import type { TakedownRow } from '../../types'
import { lockMediaCleanupOperation } from './media-cleanup-operation-locks'
import { withPostgresTransaction } from './postgres-transactions'

/** 按操作、举报、上传、生成顺序锁定；资格新读与清键、决议、完成同事务。 */
export function createPostgresMediaCleanupFinishStore(pool: { connect(): Promise<PoolClient> }): MediaCleanupFinishStore {
  return {
    finishReport(c) {
      return withPostgresTransaction(pool, async db => {
        await lockMediaCleanupOperation(db, c.operationId)
        const operation = await db.first<MediaCleanupOperationRow>(
          'SELECT * FROM media_cleanup_operations WHERE id=$1', [c.operationId])
        if (!operation || operation.kind !== 'takedown'
          || (operation.action !== 'remove' && operation.action !== 'reject')) {
          throw new Error('Cleanup finish requires an existing takedown operation')
        }
        const report = await db.first<TakedownRow>(
          'SELECT * FROM takedown_requests WHERE id=$1 FOR UPDATE', [operation.report_id])
        // 已完成操作稳定重放，不以目标后来的变化重新判断历史结果。
        if (operation.status === 'completed') return { kind: 'existing', operation, report }
        await db.query(`SELECT u.id FROM uploads u JOIN media_cleanup_targets t ON t.target_id=u.id
          WHERE t.operation_id=$1 AND t.kind='upload' ORDER BY u.id FOR UPDATE OF u`, [c.operationId])
        await db.query(`SELECT g.id FROM generations g JOIN media_cleanup_targets t ON t.target_id=g.id
          WHERE t.operation_id=$1 AND t.kind='generation' ORDER BY g.id FOR UPDATE OF g`, [c.operationId])
        // 等待锁后用新语句读取最新行；缺失来源合法，尚存来源必须符合完整冻结计划。
        const eligible = await db.first(`SELECT o.id FROM media_cleanup_operations o WHERE o.id=$1
          AND ((o.action='remove' AND o.status='prepared') OR (o.action='reject' AND o.status='reserved'
            AND NOT EXISTS (SELECT 1 FROM media_cleanup_targets WHERE operation_id=o.id)))
          AND NOT EXISTS (
            SELECT 1 FROM media_cleanup_targets t JOIN uploads u ON u.id=t.target_id
            WHERE t.operation_id=o.id AND t.kind='upload'
            AND (u.user_id IS DISTINCT FROM t.user_id OR u.r2_key IS DISTINCT FROM t.r2_key OR u.expired_at IS NULL))
          AND NOT EXISTS (
            SELECT 1 FROM media_cleanup_targets t JOIN generations g ON g.id=t.target_id
            WHERE t.operation_id=o.id AND t.kind='generation'
            AND (g.user_id IS DISTINCT FROM t.user_id OR g.removed_at IS NULL
              OR (g.output_r2_key IS NOT NULL AND g.output_r2_key IS DISTINCT FROM t.r2_key)
              OR (g.share_poster_key IS NOT NULL AND g.share_poster_key IS DISTINCT FROM t.poster_key)
              OR (t.refund_required=1 AND (g.status IS DISTINCT FROM 'failed' OR g.refunded IS DISTINCT FROM 1))))
          AND NOT EXISTS (
            SELECT 1 FROM takedown_requests r WHERE r.id=o.report_id
            AND NOT (r.status='open' OR (
              r.status IS NOT DISTINCT FROM CASE o.action WHEN 'remove' THEN 'removed' ELSE 'rejected' END
              AND r.generation_id IS NOT DISTINCT FROM o.source_id AND r.resolved_by IS NOT DISTINCT FROM o.admin_id
              AND r.resolution_note IS NOT DISTINCT FROM o.resolution_note AND r.resolved_at IS NOT DISTINCT FROM $2)))`,
        [c.operationId, c.now])
        if (!eligible) throw new Error('Cleanup finish eligibility does not match the frozen plan')
        await db.execute(`UPDATE generations SET output_r2_key=NULL,share_poster_key=NULL,updated_at=$2
          WHERE id IN (SELECT target_id FROM media_cleanup_targets WHERE operation_id=$1 AND kind='generation')`,
        [c.operationId, c.now])
        let resolved = report
        if (report) {
          resolved = await db.first<TakedownRow>(`UPDATE takedown_requests SET
            status=$2,generation_id=$3,resolved_by=$4,resolution_note=$5,resolved_at=$6 WHERE id=$1 RETURNING *`,
          [operation.report_id, operation.action === 'remove' ? 'removed' : 'rejected', operation.source_id,
            operation.admin_id, operation.resolution_note, c.now])
          if (!resolved) throw new Error('Cleanup finish report disappeared')
        }
        // 最后推进操作阶段；任何尾部约束故障均回滚此前全部写入并原样抛出。
        const completed = await db.first<MediaCleanupOperationRow>(`UPDATE media_cleanup_operations
          SET status='completed',completed_at=$2 WHERE id=$1 RETURNING *`, [c.operationId, c.now])
        if (!completed) throw new Error('Cleanup finish did not complete the operation')
        return { kind: 'completed', operation: completed, report: resolved }
      })
    },
  }
}
