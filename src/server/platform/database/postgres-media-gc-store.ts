import { assertMediaGcPrefix, type MediaGcState, type MediaGcStore } from '../../media-gc-store'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** 原生数据库读取权威媒体引用；不捕获或改写未知驱动错误。 */
export function createPostgresMediaGcStore(connection: PostgresConnection): MediaGcStore {
  const db = createPostgresDatabase(connection)
  return {
    async read(prefix) {
      assertMediaGcPrefix(prefix)
      const row = await db.first<MediaGcState>('SELECT prefix,cursor,revision FROM media_gc_state WHERE prefix=$1', [prefix])
      if (!row) throw new Error('Missing media GC state')
      return row
    },
    async advance(input) {
      assertMediaGcPrefix(input.prefix)
      // 包括NULL尾页也递增revision，旧游标观察不能跨一轮ABA复用。
      const row = await db.first<MediaGcState>(`UPDATE media_gc_state SET cursor=$1,revision=revision+1
        WHERE prefix=$2 AND revision=$3 RETURNING prefix,cursor,revision`,
      [input.nextCursor, input.prefix, input.revision])
      if (!row && !await db.first('SELECT 1 FROM media_gc_state WHERE prefix=$1', [input.prefix])) {
        throw new Error('Missing media GC state')
      }
      return row
    },
    async isProtected(key) {
      // 单语句同快照核引用、固定writer资格及未完成责任；NULL不等于空串。
      return await db.first(`WITH wanted AS (SELECT $1::text AS object_key)
        SELECT 1 AS protected FROM wanted w WHERE
        EXISTS (SELECT 1 FROM uploads u WHERE u.r2_key=w.object_key AND
          (u.expired_at IS NULL OR EXISTS (SELECT 1 FROM generations g
            WHERE g.upload_id=u.id AND g.status IN ('queued','processing'))))
        OR EXISTS (SELECT 1 FROM generations g WHERE g.removed_at IS NULL AND g.expired_at IS NULL AND
          (g.output_r2_key=w.object_key OR g.share_poster_key=w.object_key
          OR (g.status IN ('queued','processing') AND
            (('outputs/'||g.user_id||'/'||g.id||'.mp4')=w.object_key
              OR ('outputs/'||g.user_id||'/'||g.id||'-share.jpg')=w.object_key))
          OR (g.status='succeeded' AND g.output_r2_key IS NOT NULL AND g.output_r2_key<>''
            AND ('outputs/'||g.user_id||'/'||g.id||'-share.jpg')=w.object_key)))
        OR EXISTS (SELECT 1 FROM media_cleanup_targets t JOIN media_cleanup_operations o ON o.id=t.operation_id
          WHERE o.status IN ('reserved','prepared') AND (t.r2_key=w.object_key OR t.poster_key=w.object_key))
        OR EXISTS (SELECT 1 FROM media_cleanup_operations o
          WHERE o.status IN ('reserved','prepared') AND o.source_r2_key=w.object_key)`, [key]) !== null
    },
  }
}
