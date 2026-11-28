import type { SessionStore } from '../../accounts/session-store'
import type { UserRow } from '../../types'
import { ApiError } from '../../util'

/** 资格和插入在同一语句判定，注销先完成时不能为失效账户新增会话。 */
export function createD1SessionStore(db: D1Database): SessionStore {
  return {
    async load(tokenHash, now) {
      return db.prepare(`SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id
        WHERE s.id=? AND s.expires_at>? AND u.status='active'`)
        .bind(tokenHash, now).first<UserRow>()
    },
    async create(c) {
      const result = await db.prepare(`INSERT INTO sessions(id,user_id,expires_at,created_at,user_agent,ip)
        SELECT ?,id,?,?,?,? FROM users WHERE id=? AND status='active'`)
        .bind(c.id, c.expiresAt, c.createdAt, c.userAgent, c.ip, c.userId).run()
      if (result.meta.changes === 0) throw new ApiError(403, 'account_disabled')
    },
    async revoke(tokenHash) {
      await db.prepare('DELETE FROM sessions WHERE id=?').bind(tokenHash).run()
    },
  }
}
