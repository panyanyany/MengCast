import type { PoolClient } from 'pg'
import type { MediaCleanupCaptureStore, MediaCleanupOperationRow, MediaCleanupTargetRow } from '../../media-cleanup-store'
import { withPostgresTransaction } from './postgres-transactions'
import { lockMediaCleanupOperation } from './media-cleanup-operation-locks'
import { lockMediaHashes } from './media-hash-locks'

/** 按操作→哈希→上传→生成锁定范围；计划与逻辑标记同事务，不执行外部清理或退款。 */
export function createPostgresMediaCleanupCaptureStore(pool: { connect(): Promise<PoolClient> }): MediaCleanupCaptureStore {
  return {
    captureReport(c) {
      return withPostgresTransaction(pool, async db => {
        await lockMediaCleanupOperation(db, c.operationId)
        const operation = await db.first<MediaCleanupOperationRow>(
          'SELECT * FROM media_cleanup_operations WHERE id=$1', [c.operationId])
        if (!operation || operation.kind !== 'takedown' || operation.action !== 'remove') {
          throw new Error('Cleanup capture requires an existing takedown remove operation')
        }
        if (operation.status !== 'reserved') {
          const targets = await db.query<MediaCleanupTargetRow>(
            'SELECT * FROM media_cleanup_targets WHERE operation_id=$1 ORDER BY kind,target_id', [c.operationId])
          return { kind: 'existing', operation, targets }
        }
        if ((operation.sha256 !== null && operation.sha256 !== c.sha256)
          || (operation.source_sha256 !== null && operation.source_sha256 !== c.sha256)) {
          throw new Error('Cleanup capture hash does not match the frozen source')
        }
        // NULL才表示未知；空字符串等原持久值也必须取得共用锁并按原值阻断。
        if (c.sha256 !== null) await lockMediaHashes(db, [c.sha256])
        // 已失效借来上传只读；当前有效上传仍在生成锁之前按id锁定。
        await db.query(`SELECT id FROM uploads
          WHERE expired_at IS NULL AND (id=$1 OR ($2::text IS NOT NULL AND sha256=$2)) ORDER BY id FOR UPDATE`,
        [operation.source_upload_id, c.sha256])
        // 上传等待后用新语句核来源，再锁当前生成；不能拿锁前列表作为写入资格。
        const source = await db.first<{ sha256: string | null }>(
          'SELECT sha256 FROM uploads WHERE id=$1', [operation.source_upload_id])
        if (source && source.sha256 !== operation.source_sha256) {
          throw new Error('Cleanup capture hash does not match the frozen source')
        }
        const generationMatch = `g.id=$1 OR g.upload_id=$2 OR EXISTS (
          SELECT 1 FROM uploads u WHERE u.id=g.upload_id AND $3::text IS NOT NULL AND u.sha256=$3)`
        const generationParameters = [operation.source_id, operation.source_upload_id, c.sha256]
        await db.query(`SELECT g.id FROM generations g WHERE g.removed_at IS NULL
          AND (${generationMatch})
          ORDER BY g.id FOR UPDATE`, generationParameters)
        // 先识别相关责任再核整计划；缺目标不能在JOIN中过滤后静默丢失。
        // 借来行只读；资格和完整目标在同一MVCC语句冻结，不能按donor状态分两次拼集合。
        // 旧完整payload先UNION，COUNT只识别矛盾；唯一旧行才校新责任并补NULL，否则保原PK错误。
        const captured = await db.first<{ eligible: boolean }>(`WITH candidate AS (
          SELECT o.*,$3::text AS capture_hash FROM media_cleanup_operations o
          WHERE o.id=$4 AND o.status='reserved' AND NOT EXISTS (
            SELECT 1 FROM uploads u WHERE u.id=o.source_upload_id AND u.sha256 IS DISTINCT FROM o.source_sha256)
        ), retention AS (
          SELECT d.* FROM candidate o JOIN media_cleanup_operations d ON d.id<>o.id
          WHERE d.kind='retention_upload' AND d.status='prepared'
          AND substr(d.id,1,length('retention_upload:'))='retention_upload:'
          AND (d.id='retention_upload:' || o.source_upload_id OR d.source_upload_id=o.source_upload_id
            OR (o.capture_hash IS NOT NULL AND d.source_sha256=o.capture_hash)
            OR EXISTS (SELECT 1 FROM media_cleanup_targets t WHERE t.operation_id=d.id
              AND t.kind='upload' AND t.target_id=o.source_upload_id))
        ), output_retention AS (
          SELECT d.* FROM candidate o JOIN media_cleanup_operations d ON d.id<>o.id
          WHERE d.status='prepared' AND substr(d.id,1,length('retention_output:'))='retention_output:'
          AND (d.id='retention_output:' || o.source_id OR d.source_id=o.source_id
            OR d.source_upload_id=o.source_upload_id
            OR (o.capture_hash IS NOT NULL AND d.source_sha256=o.capture_hash)
            OR EXISTS (SELECT 1 FROM media_cleanup_targets t WHERE t.operation_id=d.id
              AND t.kind='generation' AND t.target_id=o.source_id))
        ), borrowed AS (
          SELECT t.* FROM candidate o JOIN media_cleanup_operations d ON d.id<>o.id
          JOIN media_cleanup_targets t ON t.operation_id=d.id
          WHERE d.kind='takedown' AND d.action='remove' AND d.status='prepared'
          AND ((o.capture_hash IS NOT NULL AND d.sha256=o.capture_hash)
            OR (o.source_upload_id IS NOT NULL AND d.source_upload_id=o.source_upload_id)
            OR (o.source_id IS NOT NULL AND d.source_id=o.source_id)
            OR EXISTS (SELECT 1 FROM media_cleanup_targets dt WHERE dt.operation_id=d.id
              AND ((dt.kind='upload' AND dt.target_id=o.source_upload_id)
                OR (dt.kind='generation' AND dt.target_id=o.source_id))))
          UNION SELECT t.* FROM retention d JOIN media_cleanup_targets t ON t.operation_id=d.id
        ), valid_sources AS (
          SELECT * FROM candidate WHERE NOT EXISTS (
            SELECT 1 FROM retention d WHERE d.id IS DISTINCT FROM ('retention_upload:' || d.source_upload_id)
            OR d.source_upload_id IS NULL OR d.source_user_id IS NULL OR d.source_r2_key IS NULL
            OR d.source_id IS NOT NULL OR d.sha256 IS NOT NULL OR d.report_id IS NOT NULL
            OR d.action IS NOT NULL OR d.admin_id IS NOT NULL OR d.resolution_note IS NOT NULL
            OR d.source_upload_expired_at IS NOT NULL OR d.prepared_at IS NULL
            OR (SELECT COUNT(*) FROM media_cleanup_targets WHERE operation_id=d.id)<>1
            OR EXISTS (SELECT 1 FROM media_cleanup_targets t WHERE t.operation_id=d.id AND (
              t.kind IS DISTINCT FROM 'upload' OR t.target_id IS DISTINCT FROM d.source_upload_id
              OR t.user_id IS DISTINCT FROM d.source_user_id OR t.r2_key IS DISTINCT FROM d.source_r2_key
              OR t.poster_key IS NOT NULL OR t.refund_required IS DISTINCT FROM 0
              OR t.notify_owner IS DISTINCT FROM 0 OR t.captured_live IS DISTINCT FROM 1))
            OR EXISTS (SELECT 1 FROM uploads u WHERE u.id=d.source_upload_id AND (
              u.user_id IS DISTINCT FROM d.source_user_id OR u.r2_key IS DISTINCT FROM d.source_r2_key
              OR u.sha256 IS DISTINCT FROM d.source_sha256 OR u.expired_at IS NULL))
          ) AND NOT EXISTS (
            SELECT 1 FROM output_retention d WHERE d.kind IS DISTINCT FROM 'retention_output'
            OR d.source_id IS NULL OR d.id IS DISTINCT FROM ('retention_output:' || d.source_id)
            OR d.source_user_id IS NULL OR d.source_r2_key IS NULL OR d.source_upload_id IS NULL
            OR d.sha256 IS NOT NULL OR d.source_upload_expired_at IS NOT NULL OR d.report_id IS NOT NULL
            OR d.action IS NOT NULL OR d.admin_id IS NOT NULL OR d.resolution_note IS NOT NULL
            OR d.prepared_at IS NULL
            OR (SELECT COUNT(*) FROM media_cleanup_targets WHERE operation_id=d.id)<>1
            OR EXISTS (SELECT 1 FROM media_cleanup_targets t WHERE t.operation_id=d.id AND (
              t.kind IS DISTINCT FROM 'generation' OR t.target_id IS DISTINCT FROM d.source_id
              OR t.user_id IS DISTINCT FROM d.source_user_id OR t.r2_key IS DISTINCT FROM d.source_r2_key
              OR t.refund_required IS DISTINCT FROM 0 OR t.notify_owner IS DISTINCT FROM 0 OR t.captured_live IS DISTINCT FROM 1))
            OR EXISTS (SELECT 1 FROM generations g JOIN media_cleanup_targets t ON t.operation_id=d.id
              WHERE g.id=d.source_id AND (g.user_id IS DISTINCT FROM d.source_user_id
                OR g.upload_id IS DISTINCT FROM d.source_upload_id OR g.expired_at IS NULL
                OR (g.output_r2_key IS NOT NULL AND g.output_r2_key IS DISTINCT FROM t.r2_key)
                OR (g.share_poster_key IS NOT NULL AND g.share_poster_key IS DISTINCT FROM t.poster_key)))
          ) AND NOT EXISTS (
            SELECT 1 FROM borrowed t JOIN uploads u ON t.kind='upload' AND u.id=t.target_id
            WHERE u.user_id IS DISTINCT FROM t.user_id OR u.r2_key IS DISTINCT FROM t.r2_key OR u.expired_at IS NULL
          ) AND NOT EXISTS (
            SELECT 1 FROM borrowed t JOIN generations g ON t.kind='generation' AND g.id=t.target_id
            WHERE g.user_id IS DISTINCT FROM t.user_id OR g.removed_at IS NULL
            OR (g.output_r2_key IS NOT NULL AND g.output_r2_key IS DISTINCT FROM t.r2_key)
            OR (g.share_poster_key IS NOT NULL AND g.share_poster_key IS DISTINCT FROM t.poster_key)
          )
        ), legacy_targets AS (
          SELECT e.id AS operation_id,'upload' AS kind,u.id AS target_id,u.user_id,u.r2_key,NULL AS poster_key,
            0 AS refund_required,0 AS notify_owner,1 AS captured_live FROM uploads u CROSS JOIN valid_sources e
          WHERE u.expired_at IS NULL AND (u.id=e.source_upload_id OR (e.capture_hash IS NOT NULL AND u.sha256=e.capture_hash))
          UNION SELECT id,'upload',source_upload_id,source_user_id,source_r2_key,NULL,0,0,0 FROM valid_sources
          WHERE source_upload_id IS NOT NULL AND source_user_id IS NOT NULL AND source_r2_key IS NOT NULL
          AND source_upload_expired_at IS NULL AND NOT EXISTS (SELECT 1 FROM uploads WHERE id=valid_sources.source_upload_id)
          UNION SELECT e.id,'generation',g.id,g.user_id,g.output_r2_key,g.share_poster_key,
            CASE WHEN g.status IN ('queued','processing') THEN 1 ELSE 0 END,
            CASE WHEN g.status IN ('queued','processing') OR (g.output_r2_key IS NOT NULL AND g.output_r2_key<>'') THEN 1 ELSE 0 END,1
          FROM generations g CROSS JOIN valid_sources e WHERE g.removed_at IS NULL AND (${generationMatch})
          UNION SELECT e.id,t.kind,t.target_id,t.user_id,t.r2_key,t.poster_key,t.refund_required,0,0
          FROM borrowed t CROSS JOIN valid_sources e
        ), legacy_counts AS (
          SELECT kind,target_id,COUNT(*) AS payload_count FROM legacy_targets GROUP BY kind,target_id
        ), output_targets AS (
          SELECT e.id AS operation_id,t.kind,t.target_id,t.user_id,t.r2_key,t.poster_key,
            0 AS refund_required,0 AS notify_owner,0 AS captured_live
          FROM output_retention d JOIN media_cleanup_targets t ON t.operation_id=d.id CROSS JOIN valid_sources e
        ), eligible AS (
          SELECT * FROM valid_sources WHERE NOT EXISTS (
            SELECT 1 FROM legacy_targets l JOIN legacy_counts n ON n.kind=l.kind AND n.target_id=l.target_id
            JOIN output_targets t ON t.kind=l.kind AND t.target_id=l.target_id
            WHERE n.payload_count=1 AND (l.user_id IS DISTINCT FROM t.user_id OR l.refund_required IS DISTINCT FROM t.refund_required
              OR (l.r2_key IS NOT NULL AND l.r2_key IS DISTINCT FROM t.r2_key)
              OR (l.poster_key IS NOT NULL AND l.poster_key IS DISTINCT FROM t.poster_key))
          )
        ), inserted AS (
          INSERT INTO media_cleanup_targets(
            operation_id,kind,target_id,user_id,r2_key,poster_key,refund_required,notify_owner,captured_live)
          SELECT l.operation_id,l.kind,l.target_id,l.user_id,
            CASE WHEN n.payload_count=1 THEN COALESCE(l.r2_key,t.r2_key) ELSE l.r2_key END,
            CASE WHEN n.payload_count=1 THEN COALESCE(l.poster_key,t.poster_key) ELSE l.poster_key END,
            l.refund_required,l.notify_owner,l.captured_live
          FROM legacy_targets l JOIN legacy_counts n ON n.kind=l.kind AND n.target_id=l.target_id
          LEFT JOIN output_targets t ON t.kind=l.kind AND t.target_id=l.target_id CROSS JOIN eligible e
          UNION SELECT t.* FROM output_targets t CROSS JOIN eligible e
          WHERE NOT EXISTS (SELECT 1 FROM legacy_targets l WHERE l.kind=t.kind AND l.target_id=t.target_id) RETURNING operation_id
        ) SELECT EXISTS (SELECT 1 FROM eligible) AS eligible,COUNT(*) AS captured_count FROM inserted`,
        [...generationParameters, c.operationId])
        if (!captured?.eligible) throw new Error('Cleanup capture source or inherited targets are inconsistent')
        if (c.sha256 !== null) {
          await db.execute(`INSERT INTO blocked_media(sha256,takedown_id,created_at) VALUES ($1,$2,$3)
            ON CONFLICT(sha256) DO NOTHING`, [c.sha256, operation.report_id, c.now])
        }
        // 仅更新已按既定顺序锁定的本次有效范围，不锁或重写借来媒体的旧时间。
        await db.execute(`UPDATE uploads AS u SET expired_at=$3 WHERE u.expired_at IS NULL
          AND (u.id=$1 OR ($2::text IS NOT NULL AND u.sha256=$2))`,
        [operation.source_upload_id, c.sha256, c.now])
        await db.execute(`UPDATE generations AS g SET removed_at=$4,updated_at=$4
          WHERE g.removed_at IS NULL AND (${generationMatch})`, [...generationParameters, c.now])
        // 最后推进计划；任意尾部约束异常都保留原错，由专用事务完整回滚。
        const prepared = await db.first<MediaCleanupOperationRow>(`UPDATE media_cleanup_operations
          SET sha256=$2,prepared_at=$3,status='prepared' WHERE id=$1 RETURNING *`, [c.operationId, c.sha256, c.now])
        if (!prepared) throw new Error('Cleanup capture did not prepare the operation')
        const targets = await db.query<MediaCleanupTargetRow>(
          'SELECT * FROM media_cleanup_targets WHERE operation_id=$1 ORDER BY kind,target_id', [c.operationId])
        return { kind: 'prepared', operation: prepared, targets }
      })
    },
  }
}
