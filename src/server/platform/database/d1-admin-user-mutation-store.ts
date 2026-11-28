import type { AdminUserMutationCommand, AdminUserMutationStore } from '../../admin-user-mutation-store'
import { ApiError, createId } from '../../util'

/** 所有资格条件在原生同批次中判定，不依赖批次外预读授权。 */
export function createD1AdminUserMutationStore(db: D1Database): AdminUserMutationStore {
  /** 每个动作均写审计；未知约束异常直接保留原对象，不重试。 */
  async function mutate(c: AdminUserMutationCommand, field: 'status' | 'role', value: string) {
    const statements = [db.prepare(`UPDATE users SET ${field}=? WHERE id=? AND status!='deleted'`).bind(value, c.targetUserId)]
    if (field === 'status' && value === 'banned') statements.push(db.prepare(`DELETE FROM sessions WHERE user_id=?
      AND EXISTS (SELECT 1 FROM users WHERE id=? AND status!='deleted')`).bind(c.targetUserId, c.targetUserId))
    const action = field === 'role' ? 'user.role' : value === 'banned' ? 'user.ban' : 'user.unban'
    statements.push(db.prepare(`INSERT INTO admin_audit(id,admin_user_id,action,target_type,target_id,detail,created_at)
      SELECT ?,?,?,'user',id,?,? FROM users WHERE id=? AND status!='deleted'`)
      .bind(createId('aud'), c.adminUserId, action, field === 'role' ? JSON.stringify({ role: value }) : null, c.now, c.targetUserId))
    const results = await db.batch(statements)
    // 无资格时每条语句均零写，批次结果即可确定404，无需再读取可能已变化的账户。
    if (results[0].meta.changes === 0) throw new ApiError(404, 'not_found')
  }
  return {
    setStatus: (command) => mutate(command, 'status', command.status),
    setRole: (command) => mutate(command, 'role', command.role),
  }
}
