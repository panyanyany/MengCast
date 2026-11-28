import type { MediaCleanupOperationRow } from '../../media-cleanup-store'
import type { MediaRetentionFinishStore } from '../../media-retention-finish-store'

/** 到期收尾独立于举报；每写复核完整计划与存续来源，不执行对象或账务副作用。 */
export function createD1MediaRetentionFinishStore(db: D1Database): MediaRetentionFinishStore {
  return { async finishRetention(c) {
    // 沿既有finish的自稳定CTE：清成NULL不会使后继资格失效，操作阶段最后推进。
    // SQL先核与纯plan校验相同的完整冻结不变量，不能先写后在JS发现坏目标。
    const eligible = `WITH eligible AS (
      SELECT o.* FROM media_cleanup_operations o JOIN media_cleanup_targets t ON t.operation_id=o.id
      WHERE o.id=? AND o.status='prepared' AND o.prepared_at IS NOT NULL
      AND o.source_user_id IS NOT NULL AND o.source_r2_key IS NOT NULL AND o.source_upload_id IS NOT NULL
      AND o.sha256 IS NULL AND o.source_upload_expired_at IS NULL AND o.report_id IS NULL
      AND o.action IS NULL AND o.admin_id IS NULL AND o.resolution_note IS NULL
      AND (SELECT COUNT(*) FROM media_cleanup_targets WHERE operation_id=o.id)=1
      AND t.user_id IS o.source_user_id AND t.r2_key IS o.source_r2_key
      AND t.captured_live IS 1 AND t.refund_required IS 0 AND t.notify_owner IS 0
      AND ((o.kind='retention_upload' AND o.id='retention_upload:' || o.source_upload_id
        AND o.source_id IS NULL AND t.kind='upload' AND t.target_id IS o.source_upload_id AND t.poster_key IS NULL
        AND NOT EXISTS (SELECT 1 FROM uploads u WHERE u.id=o.source_upload_id
          AND (u.user_id IS NOT o.source_user_id OR u.r2_key IS NOT o.source_r2_key OR u.expired_at IS NULL)))
      OR (o.kind='retention_output' AND o.source_id IS NOT NULL AND o.id='retention_output:' || o.source_id
        AND t.kind='generation' AND t.target_id IS o.source_id
        AND NOT EXISTS (SELECT 1 FROM generations g WHERE g.id=o.source_id
          AND (g.user_id IS NOT o.source_user_id OR g.upload_id IS NOT o.source_upload_id OR g.expired_at IS NULL
            OR (g.output_r2_key IS NOT NULL AND g.output_r2_key IS NOT t.r2_key)
            OR (g.share_poster_key IS NOT NULL AND g.share_poster_key IS NOT t.poster_key)))))
    )`
    const write = (sql: string, extra: unknown[] = []) => db.prepare(`${eligible} ${sql}`)
      .bind(c.operationId, ...extra)
    const results = await db.batch<MediaCleanupOperationRow>([
      db.prepare('SELECT * FROM media_cleanup_operations WHERE id=?').bind(c.operationId),
      write('SELECT * FROM eligible'),
      // 缺失来源合法；尚存output只清双键/更新时间，原expiry/share/status完整保留。
      // 上传计划完全不触碰生成；不重读当前关联上传的owner/hash重授冻结责任。
      write(`UPDATE generations SET output_r2_key=NULL,share_poster_key=NULL,updated_at=?
        WHERE id IN (SELECT source_id FROM eligible WHERE kind='retention_output')`, [c.now]),
      // 唯一完成赢家由实际RETURNING行证明；尾部约束让前面的清键同批回滚，原错误直抛。
      write(`UPDATE media_cleanup_operations SET status='completed',completed_at=?
        WHERE id IN (SELECT id FROM eligible) RETURNING *`, [c.now]),
      db.prepare('SELECT * FROM media_cleanup_operations WHERE id=?').bind(c.operationId),
    ])
    const initial = results[0].results[0], operation = results[4].results[0]
    if (!initial || (initial.kind !== 'retention_upload' && initial.kind !== 'retention_output')) {
      throw new Error('Retention finish requires an existing retention operation')
    }
    // completed不重新检查旧target或后来来源，也不授予任何新的对象删除资格。
    if (initial.status === 'completed') return { kind: 'existing', operation: initial }
    if (results[1].results.length !== 1) throw new Error('Retention finish eligibility does not match the frozen plan')
    if (results[3].results.length !== 1 || !operation || operation.status !== 'completed') {
      throw new Error('Retention finish did not complete the operation')
    }
    return { kind: 'completed', operation }
  } }
}
