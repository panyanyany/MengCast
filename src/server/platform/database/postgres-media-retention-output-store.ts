import type { PoolClient } from 'pg'
import type { MediaCleanupOperationRow, MediaCleanupTargetRow } from '../../media-cleanup-store'
import type { MediaRetentionOutputStore } from '../../media-retention-store'
import { assertRetentionOutputPlan } from '../../media-retention-output-plan'
import { lockMediaCleanupOperation } from './media-cleanup-operation-locks'
import { withPostgresTransaction } from './postgres-transactions'

type OutputSource = {
  id: string
  user_id: string
  upload_id: string
  output_r2_key: string
  share_poster_key: string | null
  source_sha256: string | null
}

/** 专用事务按op→生成锁认领；关联上传只读，避免注销持upload等待gen时反锁。 */
export function createPostgresMediaRetentionOutputStore(pool: { connect(): Promise<PoolClient> }): MediaRetentionOutputStore {
  return { claimOutput(c) {
    return withPostgresTransaction(pool, async db => {
      const id = `retention_output:${c.generationId}`
      await lockMediaCleanupOperation(db, id)
      const existing = await db.first<MediaCleanupOperationRow>('SELECT * FROM media_cleanup_operations WHERE id=$1', [id])
      // 既有持久计划优先，来源过期或删除后仍沿原目标恢复，不重新查询当前资格。
      if (existing) {
        const targets = await db.query<MediaCleanupTargetRow>(
          'SELECT * FROM media_cleanup_targets WHERE operation_id=$1 ORDER BY kind,target_id', [id])
        assertRetentionOutputPlan(c.generationId, existing, targets)
        return { kind: 'existing', operation: existing, targets }
      }
      const locked = await db.first('SELECT id FROM generations WHERE id=$1 FOR UPDATE', [c.generationId])
      // 缺行没有取得生成锁，不得将随后新出现的同ID行当作已锁来源。
      if (!locked) return { kind: 'ineligible' }
      // 锁后新MVCC语句同时读取资格与关联hash；LEFT JOIN不能锁上传，也不要求两owner一致。
      const source = await db.first<OutputSource>(`SELECT g.id,g.user_id,g.upload_id,g.output_r2_key,
        g.share_poster_key,u.sha256 AS source_sha256 FROM generations g LEFT JOIN uploads u ON u.id=g.upload_id
        WHERE g.id=$1 AND g.status='succeeded' AND g.completed_at<$2 AND g.output_r2_key IS NOT NULL
        AND g.removed_at IS NULL AND g.expired_at IS NULL`, [c.generationId, c.eligibleBefore])
      if (!source) return { kind: 'ineligible' }
      const operation = await db.first<MediaCleanupOperationRow>(`INSERT INTO media_cleanup_operations
        (id,kind,status,created_at,prepared_at,source_id,source_user_id,source_r2_key,source_upload_id,source_sha256)
        VALUES ($1,'retention_output','prepared',$2,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [id, c.now, source.id, source.user_id, source.output_r2_key, source.upload_id, source.source_sha256])
      if (!operation) throw new Error('Retention output claim did not return the inserted operation')
      const targets = await db.query<MediaCleanupTargetRow>(`INSERT INTO media_cleanup_targets
        (operation_id,kind,target_id,user_id,r2_key,poster_key,refund_required,notify_owner,captured_live)
        VALUES ($1,'generation',$2,$3,$4,$5,0,0,1) RETURNING *`,
      [id, source.id, source.user_id, source.output_r2_key, source.share_poster_key])
      assertRetentionOutputPlan(c.generationId, operation, targets)
      // 原生尾CHECK失败由同一事务回滚计划、目标和标记；保留双物理指针与分享。
      const expired = await db.execute(`UPDATE generations SET expired_at=$1,updated_at=$1
        WHERE id=$2 AND expired_at IS NULL`, [c.now, source.id])
      if (expired.changes !== 1) throw new Error('Retention output claim did not expire its locked generation')
      return { kind: 'prepared', operation, targets }
    })
  } }
}
