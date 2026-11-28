import type { PoolClient } from 'pg'
import type { UploadRow } from '../../types'
import type { MediaCleanupOperationRow, MediaCleanupTargetRow } from '../../media-cleanup-store'
import type { MediaRetentionUploadStore } from '../../media-retention-store'
import { assertRetentionUploadPlan } from '../../media-retention-upload-plan'
import { lockMediaCleanupOperation } from './media-cleanup-operation-locks'
import { withPostgresTransaction } from './postgres-transactions'

/** 专用事务按op→upload认领；不取得账户/哈希锁，不执行物理删除。 */
export function createPostgresMediaRetentionUploadStore(pool: { connect(): Promise<PoolClient> }): MediaRetentionUploadStore {
  return { claimUpload(c) {
    return withPostgresTransaction(pool, async db => {
      const id = `retention_upload:${c.uploadId}`
      await lockMediaCleanupOperation(db, id)
      const existing = await db.first<MediaCleanupOperationRow>('SELECT * FROM media_cleanup_operations WHERE id=$1', [id])
      // 当前来源失效或删除不影响既有冻结计划，重放不查询当前来源授权。
      if (existing) {
        const targets = await db.query<MediaCleanupTargetRow>(
          'SELECT * FROM media_cleanup_targets WHERE operation_id=$1 ORDER BY kind,target_id', [id])
        assertRetentionUploadPlan(c.uploadId, existing, targets)
        return { kind: 'existing', operation: existing, targets }
      }
      const locked = await db.first('SELECT id FROM uploads WHERE id=$1 FOR UPDATE', [c.uploadId])
      // 缺行没有取得上传锁，不能用随后新出现的行继续认领。
      if (!locked) return { kind: 'ineligible' }
      // 必须另发新语句：等上传锁期间生成准入可提交新引用，旧快照不能授予删除资格。
      const upload = await db.first<UploadRow>(`SELECT * FROM uploads u WHERE u.id=$1
        AND u.created_at<$2 AND u.expired_at IS NULL AND NOT EXISTS (
          SELECT 1 FROM generations g WHERE g.upload_id=u.id AND g.status IN ('queued','processing'))`,
      [c.uploadId, c.eligibleBefore])
      if (!upload) return { kind: 'ineligible' }
      const operation = await db.first<MediaCleanupOperationRow>(`INSERT INTO media_cleanup_operations
        (id,kind,status,created_at,prepared_at,source_upload_id,source_user_id,source_r2_key,
         source_sha256,source_upload_expired_at)
        VALUES ($1,'retention_upload','prepared',$2,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [id, c.now, upload.id, upload.user_id, upload.r2_key, upload.sha256, upload.expired_at])
      if (!operation) throw new Error('Retention claim did not return the inserted operation')
      const targets = await db.query<MediaCleanupTargetRow>(`INSERT INTO media_cleanup_targets
        (operation_id,kind,target_id,user_id,r2_key,poster_key,refund_required,notify_owner,captured_live)
        VALUES ($1,'upload',$2,$3,$4,NULL,0,0,1) RETURNING *`, [id, upload.id, upload.user_id, upload.r2_key])
      assertRetentionUploadPlan(c.uploadId, operation, targets)
      // 尾CHECK失败由同一事务回滚全部持久写入；原驱动异常交由事务边界原样抛出。
      const expired = await db.execute('UPDATE uploads SET expired_at=$1 WHERE id=$2 AND expired_at IS NULL', [c.now, upload.id])
      if (expired.changes !== 1) throw new Error('Retention claim did not expire its locked upload')
      return { kind: 'prepared', operation, targets }
    })
  } }
}
