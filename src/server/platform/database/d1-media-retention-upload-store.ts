import { assertRetentionUploadPlan } from '../../media-retention-upload-plan'
import type { MediaCleanupOperationRow, MediaCleanupTargetRow } from '../../media-cleanup-store'
import type { MediaRetentionUploadStore } from '../../media-retention-store'

type Eligibility = { eligible_id: string }

/** 同一D1原子批次认领到期上传；不读取对象、不按哈希扩范围或改账务。 */
export function createD1MediaRetentionUploadStore(db: D1Database): MediaRetentionUploadStore {
  return { async claimUpload(c) {
    const id = `retention_upload:${c.uploadId}`
    const eligible = `u.id=? AND u.created_at<? AND u.expired_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM generations g WHERE g.upload_id=u.id AND g.status IN ('queued','processing'))`
    const results = await db.batch<MediaCleanupOperationRow | MediaCleanupTargetRow | Eligibility>([
      db.prepare(`SELECT u.id AS eligible_id FROM uploads u WHERE ${eligible}`).bind(c.uploadId, c.eligibleBefore),
      db.prepare(`INSERT INTO media_cleanup_operations
        (id,kind,status,created_at,prepared_at,source_upload_id,source_user_id,source_r2_key,
         source_sha256,source_upload_expired_at)
        SELECT ?,'retention_upload','prepared',?,?,u.id,u.user_id,u.r2_key,u.sha256,u.expired_at
        FROM uploads u WHERE ${eligible}
        AND NOT EXISTS (SELECT 1 FROM media_cleanup_operations WHERE id=?)`)
        .bind(id, c.now, c.now, c.uploadId, c.eligibleBefore, id),
      // changes()只承接紧邻的首次INSERT，不能用相同now或当前来源状态猜首次资格。
      db.prepare(`INSERT INTO media_cleanup_targets
        (operation_id,kind,target_id,user_id,r2_key,poster_key,refund_required,notify_owner,captured_live)
        SELECT id,'upload',source_upload_id,source_user_id,source_r2_key,NULL,0,0,1
        FROM media_cleanup_operations WHERE id=? AND changes()=1`).bind(id),
      // 同批尾更新若触发原生约束，计划、目标和过期标记一起回滚，错误原样上抛。
      db.prepare(`UPDATE uploads SET expired_at=? WHERE id=? AND expired_at IS NULL AND changes()=1`)
        .bind(c.now, c.uploadId),
      db.prepare('SELECT * FROM media_cleanup_operations WHERE id=?').bind(id),
      db.prepare('SELECT * FROM media_cleanup_targets WHERE operation_id=? ORDER BY kind,target_id').bind(id),
    ])
    const row = results[4].results[0]
    if (!row) {
      if (results[0].results.length !== 0 || results[1].meta.changes !== 0
        || results[2].meta.changes !== 0 || results[3].meta.changes !== 0) {
        throw new Error('Retention claim batch did not persist an eligible upload')
      }
      return { kind: 'ineligible' }
    }
    // 既有计划先于当前来源：来源删除/到期后仍按持久目标恢复，不重建或覆盖冻结值。
    if (!('status' in row)) throw new Error('Retention operation identity is inconsistent')
    const targets = results[5].results.filter((target): target is MediaCleanupTargetRow => 'target_id' in target)
    assertRetentionUploadPlan(c.uploadId, row, targets)
    const inserted = results[1].meta.changes
    if ((inserted !== 0 && inserted !== 1) || results[2].meta.changes !== inserted || results[3].meta.changes !== inserted) {
      throw new Error('Retention claim batch write counts are inconsistent')
    }
    return { kind: inserted === 1 ? 'prepared' : 'existing', operation: row, targets }
  } }
}
