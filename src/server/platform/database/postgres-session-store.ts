import type { Pool } from 'pg'
import type { SessionStore } from '../../accounts/session-store'
import type { UserRow } from '../../types'
import { ApiError } from '../../util'
import { createPostgresDatabase } from './postgres'
import { withPostgresTransaction } from './postgres-transactions'

/** 会话只保存哈希；创建与注销共用账户锁，不取得身份锁而引入反向锁序。 */
export function createPostgresSessionStore(pool: Pick<Pool, 'connect' | 'query'>): SessionStore {
  const database = createPostgresDatabase(pool)
  return {
    load(tokenHash, now) {
      return database.first<UserRow>(`SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id
        WHERE s.id=$1 AND s.expires_at>$2 AND u.status='active'`, [tokenHash, now])
    },
    create(command) {
      return withPostgresTransaction(pool, async (transaction) => {
        // 锁等待后重新读取状态，注销先提交时不得追加有效会话。
        const account = await transaction.first<{ status: string }>('SELECT status FROM users WHERE id=$1 FOR UPDATE', [command.userId])
        if (!account || account.status !== 'active') throw new ApiError(403, 'account_disabled')
        await transaction.execute(`INSERT INTO sessions(id,user_id,expires_at,created_at,user_agent,ip)
          VALUES ($1,$2,$3,$4,$5,$6)`,
        [command.id, command.userId, command.expiresAt, command.createdAt, command.userAgent, command.ip])
      })
    },
    async revoke(tokenHash) {
      await database.execute('DELETE FROM sessions WHERE id=$1', [tokenHash])
    },
  }
}
