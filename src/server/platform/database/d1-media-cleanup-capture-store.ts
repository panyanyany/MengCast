import type { MediaCleanupCaptureStore, MediaCleanupOperationRow, MediaCleanupTargetRow } from '../../media-cleanup-store'

/** 同批捕获并核借来目标已失效且owner/key一致；本批不改借来行，资格保持稳定。 */
export function createD1MediaCleanupCaptureStore(db: D1Database): MediaCleanupCaptureStore {
  return {
    async captureReport(c) {
      // 先识别相关责任再核整计划；缺目标/坏字段不能在JOIN中过滤后静默丢失。
      // 批首借来行必须已失效；后续只标记新行，不能先改来源再让原非法资格变成合法。
      const uploadMatch = 'u.id=e.source_upload_id OR (e.capture_hash IS NOT NULL AND u.sha256=e.capture_hash)'
      const generationMatch = `g.id=e.source_id OR g.upload_id=e.source_upload_id OR EXISTS (
        SELECT 1 FROM uploads u WHERE u.id=g.upload_id AND e.capture_hash IS NOT NULL AND u.sha256=e.capture_hash)`
      const eligible = `WITH candidate AS (
        SELECT o.*,? AS capture_hash,? AS captured_at FROM media_cleanup_operations o
        WHERE o.id=? AND o.status='reserved' AND o.kind='takedown' AND o.action='remove'
        AND (o.sha256 IS NULL OR o.sha256 IS ?) AND (o.source_sha256 IS NULL OR o.source_sha256 IS ?)
        AND NOT EXISTS (SELECT 1 FROM uploads u WHERE u.id=o.source_upload_id AND u.sha256 IS NOT o.source_sha256)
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
          SELECT 1 FROM retention d WHERE d.id IS NOT ('retention_upload:' || d.source_upload_id)
          OR d.source_upload_id IS NULL OR d.source_user_id IS NULL OR d.source_r2_key IS NULL
          OR d.source_id IS NOT NULL OR d.sha256 IS NOT NULL OR d.report_id IS NOT NULL
          OR d.action IS NOT NULL OR d.admin_id IS NOT NULL OR d.resolution_note IS NOT NULL
          OR d.source_upload_expired_at IS NOT NULL OR d.prepared_at IS NULL
          OR (SELECT COUNT(*) FROM media_cleanup_targets WHERE operation_id=d.id)<>1
          OR EXISTS (SELECT 1 FROM media_cleanup_targets t WHERE t.operation_id=d.id AND (
            t.kind IS NOT 'upload' OR t.target_id IS NOT d.source_upload_id
            OR t.user_id IS NOT d.source_user_id OR t.r2_key IS NOT d.source_r2_key
            OR t.poster_key IS NOT NULL OR t.refund_required IS NOT 0
            OR t.notify_owner IS NOT 0 OR t.captured_live IS NOT 1))
          OR EXISTS (SELECT 1 FROM uploads u WHERE u.id=d.source_upload_id AND (
            u.user_id IS NOT d.source_user_id OR u.r2_key IS NOT d.source_r2_key
            OR u.sha256 IS NOT d.source_sha256 OR u.expired_at IS NULL))
        ) AND NOT EXISTS (
          SELECT 1 FROM output_retention d WHERE d.kind IS NOT 'retention_output'
          OR d.source_id IS NULL OR d.id IS NOT ('retention_output:' || d.source_id)
          OR d.source_user_id IS NULL OR d.source_r2_key IS NULL OR d.source_upload_id IS NULL
          OR d.sha256 IS NOT NULL OR d.source_upload_expired_at IS NOT NULL OR d.report_id IS NOT NULL
          OR d.action IS NOT NULL OR d.admin_id IS NOT NULL OR d.resolution_note IS NOT NULL
          OR d.prepared_at IS NULL
          OR (SELECT COUNT(*) FROM media_cleanup_targets WHERE operation_id=d.id)<>1
          OR EXISTS (SELECT 1 FROM media_cleanup_targets t WHERE t.operation_id=d.id AND (
            t.kind IS NOT 'generation' OR t.target_id IS NOT d.source_id
            OR t.user_id IS NOT d.source_user_id OR t.r2_key IS NOT d.source_r2_key
            OR t.refund_required IS NOT 0 OR t.notify_owner IS NOT 0 OR t.captured_live IS NOT 1))
          OR EXISTS (SELECT 1 FROM generations g JOIN media_cleanup_targets t ON t.operation_id=d.id
            WHERE g.id=d.source_id AND (g.user_id IS NOT d.source_user_id
              OR g.upload_id IS NOT d.source_upload_id OR g.expired_at IS NULL
              OR (g.output_r2_key IS NOT NULL AND g.output_r2_key IS NOT t.r2_key)
              OR (g.share_poster_key IS NOT NULL AND g.share_poster_key IS NOT t.poster_key)))
        ) AND NOT EXISTS (
          SELECT 1 FROM borrowed t JOIN uploads u ON t.kind='upload' AND u.id=t.target_id
          WHERE u.user_id IS NOT t.user_id OR u.r2_key IS NOT t.r2_key OR u.expired_at IS NULL
        ) AND NOT EXISTS (
          SELECT 1 FROM borrowed t JOIN generations g ON t.kind='generation' AND g.id=t.target_id
          WHERE g.user_id IS NOT t.user_id OR g.removed_at IS NULL
          OR (g.output_r2_key IS NOT NULL AND g.output_r2_key IS NOT t.r2_key)
          OR (g.share_poster_key IS NOT NULL AND g.share_poster_key IS NOT t.poster_key)
        )
      ), legacy_targets AS (
        SELECT e.id AS operation_id,'upload' AS kind,u.id AS target_id,u.user_id,u.r2_key,NULL AS poster_key,
          0 AS refund_required,0 AS notify_owner,1 AS captured_live FROM uploads u CROSS JOIN valid_sources e
        WHERE u.expired_at IS NULL AND (${uploadMatch})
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
          WHERE n.payload_count=1 AND (l.user_id IS NOT t.user_id OR l.refund_required IS NOT t.refund_required
            OR (l.r2_key IS NOT NULL AND l.r2_key IS NOT t.r2_key)
            OR (l.poster_key IS NOT NULL AND l.poster_key IS NOT t.poster_key))
        )
      )`
      // 旧完整payload先UNION；COUNT只识别矛盾，不选赢家。唯一旧行才校新责任并补NULL键。
      // 每条写入重新带上同一资格，不以批首观察结果作为后续无条件写入授权。
      const write = (sql: string, extra: unknown[] = []) => db.prepare(`${eligible} ${sql}`)
        .bind(c.sha256, c.now, c.operationId, c.sha256, c.sha256, ...extra)
      const results = await db.batch<MediaCleanupOperationRow | MediaCleanupTargetRow>([
        db.prepare('SELECT * FROM media_cleanup_operations WHERE id=?').bind(c.operationId),
        write('SELECT * FROM eligible'),
        // 一条集合INSERT：旧矛盾各行原样保留触发原生PK；新责任不重算live/退款/通知分类。
        write(`INSERT INTO media_cleanup_targets(
          operation_id,kind,target_id,user_id,r2_key,poster_key,refund_required,notify_owner,captured_live)
          SELECT l.operation_id,l.kind,l.target_id,l.user_id,
            CASE WHEN n.payload_count=1 THEN COALESCE(l.r2_key,t.r2_key) ELSE l.r2_key END,
            CASE WHEN n.payload_count=1 THEN COALESCE(l.poster_key,t.poster_key) ELSE l.poster_key END,
            l.refund_required,l.notify_owner,l.captured_live
          FROM legacy_targets l JOIN legacy_counts n ON n.kind=l.kind AND n.target_id=l.target_id
          LEFT JOIN output_targets t ON t.kind=l.kind AND t.target_id=l.target_id CROSS JOIN eligible e
          UNION SELECT t.* FROM output_targets t CROSS JOIN eligible e
          WHERE NOT EXISTS (SELECT 1 FROM legacy_targets l WHERE l.kind=t.kind AND l.target_id=t.target_id)`),
        write(`INSERT INTO blocked_media(sha256,takedown_id,created_at)
          SELECT capture_hash,report_id,captured_at FROM eligible WHERE capture_hash IS NOT NULL
          ON CONFLICT(sha256) DO NOTHING`),
        // 只标记本次原范围内尚有效的行；借来行资格在批首已成立，后续不重写其旧时间。
        write(`UPDATE uploads AS u SET expired_at=? WHERE u.expired_at IS NULL
          AND EXISTS (SELECT 1 FROM eligible e WHERE ${uploadMatch})`, [c.now]),
        write(`UPDATE generations AS g SET removed_at=?,updated_at=? WHERE g.removed_at IS NULL
          AND EXISTS (SELECT 1 FROM eligible e WHERE ${generationMatch})`, [c.now, c.now]),
        // 最后推进计划；尾部约束异常仍由整个batch回滚，目标不会半提交。
        write("UPDATE media_cleanup_operations SET sha256=?,prepared_at=?,status='prepared' WHERE id IN (SELECT id FROM eligible)", [c.sha256, c.now]),
        db.prepare('SELECT * FROM media_cleanup_operations WHERE id=?').bind(c.operationId),
        db.prepare('SELECT * FROM media_cleanup_targets WHERE operation_id=? ORDER BY kind,target_id').bind(c.operationId),
      ])
      const initial = results[0].results[0], operation = results[7].results[0]
      if (!initial || !('status' in initial) || initial.kind !== 'takedown' || initial.action !== 'remove') {
        throw new Error('Cleanup capture requires an existing takedown remove operation')
      }
      if (initial.status === 'reserved' && results[1].results.length === 0) {
        throw new Error('Cleanup capture source or inherited targets are inconsistent')
      }
      if (!operation || !('status' in operation) || operation.status === 'reserved') {
        throw new Error('Cleanup capture did not prepare the operation')
      }
      return {
        kind: initial.status === 'reserved' ? 'prepared' : 'existing', operation,
        targets: results[8].results.filter((row): row is MediaCleanupTargetRow => 'target_id' in row),
      }
    },
  }
}
