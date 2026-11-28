import type { Pool } from 'pg'
import type { AdminUserMutationCommand, AdminUserMutationStore } from '../../admin-user-mutation-store'
import { ApiError, createId } from '../../util'
import { withPostgresTransaction } from './postgres-transactions'

/** 与会话创建共用目标用户行锁，锁等待后重新判定账户资格。 */
export function createPostgresAdminUserMutationStore(pool: Pick<Pool, 'connect'>): AdminUserMutationStore {
  /** 状态、角色、会话和审计只在同一专用事务写入，未知错误保留原对象。 */
  function mutate(c: AdminUserMutationCommand, field: 'status' | 'role', value: string) {
    return withPostgresTransaction(pool, async (database) => {
      const user = await database.first<{ status: string }>('SELECT status FROM users WHERE id=$1 FOR UPDATE', [c.targetUserId])
      if (!user || user.status === 'deleted') throw new ApiError(404, 'not_found')
      await database.execute(`UPDATE users SET ${field}=$1 WHERE id=$2`, [value, c.targetUserId])
      if (field === 'status' && value === 'banned') await database.execute('DELETE FROM sessions WHERE user_id=$1', [c.targetUserId])
      const action = field === 'role' ? 'user.role' : value === 'banned' ? 'user.ban' : 'user.unban'
      // 重复动作仍新增独立审计，不以状态相同作为幂等或无操作判断。
      await database.execute(`INSERT INTO admin_audit(id,admin_user_id,action,target_type,target_id,detail,created_at)
        VALUES ($1,$2,$3,'user',$4,$5,$6)`,
      [createId('aud'), c.adminUserId, action, c.targetUserId, field === 'role' ? JSON.stringify({ role: value }) : null, c.now])
    })
  }
  return {
    setStatus: (command) => mutate(command, 'status', command.status),
    setRole: (command) => mutate(command, 'role', command.role),
  }
}
