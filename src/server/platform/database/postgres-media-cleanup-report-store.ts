import type { PoolClient } from 'pg'
import type { MediaCleanupOperationRow, MediaCleanupReportClaimResult, MediaCleanupReportStore } from '../../media-cleanup-store'
import { lockMediaCleanupOperation } from './media-cleanup-operation-locks'
import { withPostgresTransaction } from './postgres-transactions'

type SourceSnapshot = Pick<MediaCleanupOperationRow,
  'source_upload_id' | 'source_user_id' | 'source_r2_key' | 'source_sha256' | 'source_upload_expired_at'>

/** 使用独立PG事务冻结举报动作，外部执行留给后续流程。 */
export function createPostgresMediaCleanupReportStore(pool: { connect(): Promise<PoolClient> }): MediaCleanupReportStore {
  return {
    reserveReport(c) {
      return withPostgresTransaction<MediaCleanupReportClaimResult>(pool, async db => {
        const operationId = `report:${c.reportId}`
        await lockMediaCleanupOperation(db, operationId)
        // 既有计划先于当前报告和来源资格；恢复不得重新解释原请求参数。
        const existing = await db.first<MediaCleanupOperationRow>('SELECT * FROM media_cleanup_operations WHERE report_id=$1', [c.reportId])
        if (existing) {
          if (existing.action !== c.action || (c.action === 'remove' && c.generationId !== null && c.generationId !== existing.source_id)) {
            return { kind: 'conflict' }
          }
          return { kind: 'existing', operation: existing }
        }
        const report = await db.first<{ status: string; generation_id: string | null }>(
          'SELECT status,generation_id FROM takedown_requests WHERE id=$1 FOR UPDATE', [c.reportId])
        if (!report) return { kind: 'not_found' }
        if (report.status !== 'open') return { kind: 'already_resolved' }
        // 报告锁等待结束后用新语句读来源；上传缺失保留任务原upload_id，不新增拒绝。
        const generationId = c.action === 'remove' && c.generationId !== null ? c.generationId : report.generation_id
        const source = generationId === null ? null : await db.first<SourceSnapshot>(
          `SELECT g.upload_id AS source_upload_id,g.user_id AS source_user_id,u.r2_key AS source_r2_key,
           u.sha256 AS source_sha256,u.expired_at AS source_upload_expired_at
           FROM generations g LEFT JOIN uploads u ON u.id=g.upload_id WHERE g.id=$1`, [generationId])
        if (c.action === 'remove' && source === null) return { kind: 'generation_not_found' }
        const operation = await db.first<MediaCleanupOperationRow>(`INSERT INTO media_cleanup_operations
          (id,kind,status,created_at,report_id,action,admin_id,resolution_note,source_id,
           source_upload_id,source_user_id,source_r2_key,source_sha256,source_upload_expired_at,sha256)
          VALUES ($1,'takedown','reserved',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$11) RETURNING *`,
        [operationId, c.now, c.reportId, c.action, c.adminId, c.note, generationId,
          source?.source_upload_id ?? null, source?.source_user_id ?? null, source?.source_r2_key ?? null,
          source?.source_sha256 ?? null, source?.source_upload_expired_at ?? null])
        if (!operation) throw new Error('Cleanup reservation did not return the inserted operation')
        return { kind: 'reserved', operation }
      })
    },
  }
}
