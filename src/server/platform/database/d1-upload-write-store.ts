import type { UploadWriteStore, UploadReserveResult, UploadActivateResult } from '../../upload-write-store'

/** 资格判定与条件写入均处于同一D1原生batch，批外普通预检不提供写入授权。 */
export function createD1UploadWriteStore(db: D1Database): UploadWriteStore {
  /** 批内结果决定拒绝分类，实际写入数必须与成功资格一致；未知驱动异常不捕获。 */
  async function write<T extends UploadReserveResult | UploadActivateResult>(statements: D1PreparedStatement[], success: T): Promise<T> {
    const results = await db.batch<{ outcome: T }>(statements)
    const outcome = results[0].results[0]?.outcome
    if (!outcome || results[1].meta.changes !== (outcome === success ? 1 : 0)) throw new Error('Upload write result does not match batch eligibility')
    return outcome
  }
  return {
    reserve(c) {
      return write<UploadReserveResult>([
        db.prepare(`SELECT CASE
          WHEN NOT EXISTS (SELECT 1 FROM users WHERE id=? AND status='active') THEN 'account_disabled'
          WHEN EXISTS (SELECT 1 FROM blocked_media WHERE sha256=?) THEN 'content_blocked'
          ELSE 'reserved' END AS outcome`).bind(c.userId,c.sha256),
        db.prepare(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,sha256,created_at,write_state)
          SELECT ?,?,?,?,?,?,?,'pending' WHERE EXISTS (SELECT 1 FROM users WHERE id=? AND status='active')
          AND NOT EXISTS (SELECT 1 FROM blocked_media WHERE sha256=?)`)
          .bind(c.id,c.userId,c.r2Key,c.contentType,c.sizeBytes,c.sha256,c.createdAt,c.userId,c.sha256),
      ], 'reserved')
    },
    activate(c) {
      return write<UploadActivateResult>([
        db.prepare(`SELECT CASE
          WHEN NOT EXISTS (SELECT 1 FROM users WHERE id=? AND status='active') THEN 'account_disabled'
          WHEN NOT EXISTS (SELECT 1 FROM uploads WHERE id=? AND user_id=? AND expired_at IS NULL) THEN 'invalid_upload'
          WHEN EXISTS (SELECT 1 FROM uploads u JOIN blocked_media b ON b.sha256=u.sha256 WHERE u.id=? AND u.user_id=?) THEN 'content_blocked'
          ELSE 'ready' END AS outcome`).bind(c.userId,c.id,c.userId,c.id,c.userId),
        db.prepare(`UPDATE uploads SET write_state='ready' WHERE id=? AND user_id=? AND expired_at IS NULL
          AND EXISTS (SELECT 1 FROM users WHERE id=? AND status='active')
          AND NOT EXISTS (SELECT 1 FROM blocked_media WHERE sha256=uploads.sha256)`).bind(c.id,c.userId,c.userId),
      ], 'ready')
    },
    // 普通预检仅减少无效审核，预约与激活仍必须重新核对同一阻断事实。
    async isBlocked(sha256) {
      return (await db.prepare('SELECT 1 AS blocked FROM blocked_media WHERE sha256=?').bind(sha256).first()) !== null
    },
  }
}
