import { assertRetentionOutputPlan } from '../../media-retention-output-plan'
import type { MediaCleanupOperationRow, MediaCleanupTargetRow } from '../../media-cleanup-store'
import type { MediaRetentionOutputStore } from '../../media-retention-store'

type Eligibility = { eligible_id: string }

/** 单个D1原子批次冻结自身成片责任；关联上传只读，不扩范围或修改账务。 */
export function createD1MediaRetentionOutputStore(db: D1Database): MediaRetentionOutputStore {
  return { async claimOutput(c) {
    const id = `retention_output:${c.generationId}`
    const eligible = `g.id=? AND g.status='succeeded' AND g.completed_at<?
      AND g.output_r2_key IS NOT NULL AND g.removed_at IS NULL AND g.expired_at IS NULL`
    const results = await db.batch<MediaCleanupOperationRow | MediaCleanupTargetRow | Eligibility>([
      db.prepare(`SELECT g.id AS eligible_id FROM generations g WHERE ${eligible}`)
        .bind(c.generationId, c.eligibleBefore),
      db.prepare(`INSERT INTO media_cleanup_operations
        (id,kind,status,created_at,prepared_at,source_id,source_user_id,source_r2_key,source_upload_id,source_sha256)
        SELECT ?,'retention_output','prepared',?,?,g.id,g.user_id,g.output_r2_key,g.upload_id,u.sha256
        FROM generations g LEFT JOIN uploads u ON u.id=g.upload_id WHERE ${eligible}
        AND NOT EXISTS (SELECT 1 FROM media_cleanup_operations WHERE id=?)`)
        .bind(id, c.now, c.now, c.generationId, c.eligibleBefore, id),
      // 紧邻INSERT的changes()授予本次首次目标写入，不以当前时间或过期状态猜首次资格。
      db.prepare(`INSERT INTO media_cleanup_targets
        (operation_id,kind,target_id,user_id,r2_key,poster_key,refund_required,notify_owner,captured_live)
        SELECT o.id,'generation',o.source_id,o.source_user_id,o.source_r2_key,g.share_poster_key,0,0,1
        FROM media_cleanup_operations o JOIN generations g ON g.id=o.source_id
        WHERE o.id=? AND changes()=1`).bind(id),
      // 紧邻单目标写入才允许失效；保留双物理指针和分享，尾约束失败由原生batch整体回滚。
      db.prepare(`UPDATE generations SET expired_at=?,updated_at=?
        WHERE id=? AND expired_at IS NULL AND changes()=1`).bind(c.now, c.now, c.generationId),
      db.prepare('SELECT * FROM media_cleanup_operations WHERE id=?').bind(id),
      db.prepare('SELECT * FROM media_cleanup_targets WHERE operation_id=? ORDER BY kind,target_id').bind(id),
    ])
    const row = results[4].results[0]
    if (!row) {
      if (results[0].results.length !== 0 || results[1].meta.changes !== 0
        || results[2].meta.changes !== 0 || results[3].meta.changes !== 0) {
        throw new Error('Retention output claim batch did not persist an eligible generation')
      }
      return { kind: 'ineligible' }
    }
    // 已有稳定操作使INSERT及后继changes链均为零，校验坏计划不会先修改任何业务行。
    if (!('status' in row)) throw new Error('Retention output operation identity is inconsistent')
    const targets = results[5].results.filter((target): target is MediaCleanupTargetRow => 'target_id' in target)
    assertRetentionOutputPlan(c.generationId, row, targets)
    const inserted = results[1].meta.changes
    if ((inserted !== 0 && inserted !== 1) || results[2].meta.changes !== inserted || results[3].meta.changes !== inserted) {
      throw new Error('Retention output claim batch write counts are inconsistent')
    }
    return { kind: inserted === 1 ? 'prepared' : 'existing', operation: row, targets }
  } }
}
