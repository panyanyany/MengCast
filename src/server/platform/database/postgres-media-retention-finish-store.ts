import type { PoolClient } from 'pg'
import type { GenerationRow, UploadRow } from '../../types'
import type { MediaCleanupOperationRow, MediaCleanupTargetRow } from '../../media-cleanup-store'
import type { MediaRetentionFinishStore } from '../../media-retention-finish-store'
import { assertRetentionUploadPlan } from '../../media-retention-upload-plan'
import { assertRetentionOutputPlan } from '../../media-retention-output-plan'
import { lockMediaCleanupOperation } from './media-cleanup-operation-locks'
import { withPostgresTransaction } from './postgres-transactions'

/** 到期收尾按op→本kind来源加锁，不取账户、hash、关联上传或其它计划反向锁。 */
export function createPostgresMediaRetentionFinishStore(pool: { connect(): Promise<PoolClient> }): MediaRetentionFinishStore {
  return { finishRetention(c) {
    return withPostgresTransaction(pool, async db => {
      await lockMediaCleanupOperation(db, c.operationId)
      const operation = await db.first<MediaCleanupOperationRow>(
        'SELECT * FROM media_cleanup_operations WHERE id=$1', [c.operationId])
      if (!operation || (operation.kind !== 'retention_upload' && operation.kind !== 'retention_output')) {
        throw new Error('Retention finish requires an existing retention operation')
      }
      // completed仅稳定重放，不读取旧target或根据后来来源重新授权删除。
      if (operation.status === 'completed') return { kind: 'existing', operation }
      const targets = await db.query<MediaCleanupTargetRow>(
        'SELECT * FROM media_cleanup_targets WHERE operation_id=$1 ORDER BY kind,target_id', [c.operationId])
      if (operation.kind === 'retention_upload') {
        // 上传纯校验器沿既有claim约定接收真实id；本入口另外检查持久canonical操作编号。
        if (operation.source_upload_id === null || operation.id !== `retention_upload:${operation.source_upload_id}`) {
          throw new Error('Retention upload operation identity is inconsistent')
        }
        assertRetentionUploadPlan(operation.source_upload_id, operation, targets)
        const locked = await db.first('SELECT id FROM uploads WHERE id=$1 FOR UPDATE', [operation.source_upload_id])
        if (locked) {
          // 等锁后独立语句重读；不核当前hash，也不写上传或生成元数据。
          const upload = await db.first<UploadRow>('SELECT * FROM uploads WHERE id=$1', [operation.source_upload_id])
          if (!upload || upload.user_id !== operation.source_user_id || upload.r2_key !== operation.source_r2_key
            || upload.expired_at === null) throw new Error('Retention upload source does not match the frozen plan')
        }
      } else {
        if (operation.source_id === null) throw new Error('Retention output operation identity is inconsistent')
        assertRetentionOutputPlan(operation.source_id, operation, targets)
        const locked = await db.first('SELECT id FROM generations WHERE id=$1 FOR UPDATE', [operation.source_id])
        if (locked) {
          // 尚存来源必须沿冻结owner/upload；允许removed或已被其它清理清成NULL。
          const generation = await db.first<GenerationRow>('SELECT * FROM generations WHERE id=$1', [operation.source_id])
          const target = targets[0]
          if (!generation || generation.user_id !== operation.source_user_id || generation.upload_id !== operation.source_upload_id
            || generation.expired_at === null
            || (generation.output_r2_key !== null && generation.output_r2_key !== target.r2_key)
            || (generation.share_poster_key !== null && generation.share_poster_key !== target.poster_key)) {
            throw new Error('Retention output source does not match the frozen plan')
          }
          // 仅实际取得锁的来源可清键；缺行后不能盲UPDATE后来出现的同ID行。
          const cleared = await db.execute(`UPDATE generations SET output_r2_key=NULL,share_poster_key=NULL,updated_at=$2
            WHERE id=$1`, [operation.source_id, c.now])
          if (cleared.changes !== 1) throw new Error('Retention finish did not clear its locked generation')
        }
      }
      // 最后推进操作；真实尾CHECK/UNIQUE与清键同事务整退，原Error/stack沿事务边界直抛。
      const completed = await db.first<MediaCleanupOperationRow>(`UPDATE media_cleanup_operations
        SET status='completed',completed_at=$2 WHERE id=$1 AND status='prepared' RETURNING *`, [c.operationId, c.now])
      if (!completed) throw new Error('Retention finish did not complete the operation')
      return { kind: 'completed', operation: completed }
    })
  } }
}
