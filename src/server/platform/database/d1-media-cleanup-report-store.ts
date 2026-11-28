import type { MediaCleanupOperationRow, MediaCleanupReportStore } from '../../media-cleanup-store'

interface ReportEligibility {
  status: string
  selected_generation_id: string | null
}

/** 在同一D1批次内冻结来源并读取持久计划；不执行目标捕获或外部副作用。 */
export function createD1MediaCleanupReportStore(db: D1Database): MediaCleanupReportStore {
  return {
    async reserveReport(c) {
      const selected = "CASE WHEN ?='remove' AND ? IS NOT NULL THEN ? ELSE r.generation_id END"
      const results = await db.batch<MediaCleanupOperationRow | ReportEligibility>([
        db.prepare(`SELECT r.status,g.id AS selected_generation_id FROM takedown_requests r
          LEFT JOIN generations g ON g.id=${selected} WHERE r.id=?`)
          .bind(c.action, c.generationId, c.generationId, c.reportId),
        db.prepare(`INSERT INTO media_cleanup_operations
          (id,kind,status,created_at,report_id,action,admin_id,resolution_note,source_id,
           source_upload_id,source_user_id,source_r2_key,source_sha256,source_upload_expired_at,sha256)
          SELECT ?,'takedown','reserved',?,?,?,?,?,${selected},g.upload_id,g.user_id,u.r2_key,u.sha256,u.expired_at,u.sha256
          FROM takedown_requests r LEFT JOIN generations g ON g.id=${selected}
          LEFT JOIN uploads u ON u.id=g.upload_id
          WHERE r.id=? AND r.status='open' AND (?='reject' OR g.id IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM media_cleanup_operations WHERE report_id=?)
          ON CONFLICT(report_id) DO NOTHING`)
          .bind(`report:${c.reportId}`, c.now, c.reportId, c.action, c.adminId, c.note,
            c.action, c.generationId, c.generationId, c.action, c.generationId, c.generationId,
            c.reportId, c.action, c.reportId),
        db.prepare('SELECT * FROM media_cleanup_operations WHERE report_id=?').bind(c.reportId),
      ])
      // 已有计划优先：当前举报或来源删除不能破坏恢复入口，也不能重定向原目标。
      const operation = results[2].results[0]
      if (operation && 'report_id' in operation) {
        if (operation.action !== c.action || (c.action === 'remove' && c.generationId !== null && c.generationId !== operation.source_id)) {
          return { kind: 'conflict' }
        }
        return { kind: results[1].meta.changes === 1 ? 'reserved' : 'existing', operation }
      }
      const report = results[0].results[0]
      if (!report) return { kind: 'not_found' }
      if (!('selected_generation_id' in report)) throw new Error('Cleanup report eligibility result is invalid')
      if (report.status !== 'open') return { kind: 'already_resolved' }
      if (c.action === 'remove' && report.selected_generation_id === null) return { kind: 'generation_not_found' }
      throw new Error('Cleanup reservation result does not match batch eligibility')
    },
  }
}
