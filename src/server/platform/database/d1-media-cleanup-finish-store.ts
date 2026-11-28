import type { MediaCleanupFinishStore, MediaCleanupOperationRow } from '../../media-cleanup-store'
import type { TakedownRow } from '../../types'

/** 每写复核自稳定资格，元数据、举报及计划同一batch；不执行退款或物理删除。 */
export function createD1MediaCleanupFinishStore(db: D1Database): MediaCleanupFinishStore {
  return {
    async finishReport(c) {
      const eligible = `WITH eligible AS (
        SELECT o.* FROM media_cleanup_operations o WHERE o.id=? AND o.kind='takedown'
        AND ((o.action='remove' AND o.status='prepared') OR (o.action='reject' AND o.status='reserved'
          AND NOT EXISTS (SELECT 1 FROM media_cleanup_targets WHERE operation_id=o.id)))
        AND NOT EXISTS (
          SELECT 1 FROM media_cleanup_targets t JOIN uploads u ON u.id=t.target_id
          WHERE t.operation_id=o.id AND t.kind='upload'
          AND (u.user_id IS NOT t.user_id OR u.r2_key IS NOT t.r2_key OR u.expired_at IS NULL))
        AND NOT EXISTS (
          SELECT 1 FROM media_cleanup_targets t JOIN generations g ON g.id=t.target_id
          WHERE t.operation_id=o.id AND t.kind='generation'
          AND (g.user_id IS NOT t.user_id OR g.removed_at IS NULL
            OR (g.output_r2_key IS NOT NULL AND g.output_r2_key IS NOT t.r2_key)
            OR (g.share_poster_key IS NOT NULL AND g.share_poster_key IS NOT t.poster_key)
            OR (t.refund_required=1 AND (g.status IS NOT 'failed' OR g.refunded IS NOT 1))))
        AND NOT EXISTS (
          SELECT 1 FROM takedown_requests r WHERE r.id=o.report_id
          AND NOT (r.status='open' OR (
            r.status IS CASE o.action WHEN 'remove' THEN 'removed' ELSE 'rejected' END
            AND r.generation_id IS o.source_id AND r.resolved_by IS o.admin_id
            AND r.resolution_note IS o.resolution_note AND r.resolved_at IS ?)))
      )`
      // 清键允许原值或NULL，报告允许open或精确等价；本批写入不会使后续资格失效。
      const write = (sql: string, extra: unknown[] = []) => db.prepare(`${eligible} ${sql}`)
        .bind(c.operationId, c.now, ...extra)
      const results = await db.batch<MediaCleanupOperationRow | TakedownRow>([
        db.prepare('SELECT * FROM media_cleanup_operations WHERE id=?').bind(c.operationId),
        write('SELECT * FROM eligible'),
        write(`UPDATE generations SET output_r2_key=NULL,share_poster_key=NULL,updated_at=?
          WHERE id IN (SELECT t.target_id FROM eligible e JOIN media_cleanup_targets t ON t.operation_id=e.id
            WHERE t.kind='generation')`, [c.now]),
        write(`UPDATE takedown_requests SET
          status=(SELECT CASE action WHEN 'remove' THEN 'removed' ELSE 'rejected' END FROM eligible),
          generation_id=(SELECT source_id FROM eligible), resolved_by=(SELECT admin_id FROM eligible),
          resolution_note=(SELECT resolution_note FROM eligible), resolved_at=?
          WHERE id IN (SELECT report_id FROM eligible)`, [c.now]),
        // 操作最后改变阶段；任何未知尾约束都由原生batch完整回滚并保留原驱动错误。
        // RETURNING行证明本次确实完成，避免依赖不同执行外壳的meta计数。
        write(`UPDATE media_cleanup_operations SET status='completed',completed_at=?
          WHERE id IN (SELECT id FROM eligible) RETURNING id`, [c.now]),
        db.prepare('SELECT * FROM media_cleanup_operations WHERE id=?').bind(c.operationId),
        db.prepare(`SELECT r.* FROM takedown_requests r JOIN media_cleanup_operations o ON o.report_id=r.id
          WHERE o.id=?`).bind(c.operationId),
      ])
      const initial = results[0].results[0], operation = results[5].results[0]
      if (!initial || !('kind' in initial) || initial.kind !== 'takedown'
        || (initial.action !== 'remove' && initial.action !== 'reject')) {
        throw new Error('Cleanup finish requires an existing takedown operation')
      }
      if (initial.status !== 'completed' && results[1].results.length === 0) {
        // 资格初始不成立时，每条条件写均为零变化，不能发生部分提交。
        throw new Error('Cleanup finish eligibility does not match the frozen plan')
      }
      if (!operation || !('kind' in operation) || operation.status !== 'completed'
        || (initial.status !== 'completed' && results[4].results.length !== 1)) {
        throw new Error('Cleanup finish did not complete the operation')
      }
      const report = results[6].results[0]
      return {
        kind: initial.status === 'completed' ? 'existing' : 'completed', operation,
        report: report && 'reporter_email' in report ? report : null,
      }
    },
  }
}
