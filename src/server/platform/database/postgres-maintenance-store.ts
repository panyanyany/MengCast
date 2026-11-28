import type { Pool } from 'pg'
import { withPostgresTransaction } from './postgres-transactions'
import { lockPostgresAccounts } from './account-locks'
import { expirePostgresCredits } from './postgres-credits'

/** 常规维护的数据库批次；退款/到期复用账户锁，不能无锁直接改积分缓存。 */
export function createPostgresMaintenanceStore(pool: Pool) {
  return { cleanup(now: string) {
    const cancelBefore = new Date(Date.parse(now) - 24 * 3600_000).toISOString()
    return withPostgresTransaction(pool, async database => {
      // 全站读取现有到期候选，不偷加50条上限；锁后重新读每账户批次。
      const owners = await database.query<{ user_id: string }>(`SELECT DISTINCT user_id FROM credit_grants
        WHERE remaining>0 AND expires_at IS NOT NULL AND expires_at<=$1`, [now])
      if (owners.length) await lockPostgresAccounts(database, owners.map(row => row.user_id))
      await database.execute('DELETE FROM sessions WHERE expires_at<$1', [now])
      await database.execute("UPDATE orders SET status='canceled',updated_at=$1 WHERE status='pending' AND created_at<$2", [now, cancelBefore])
      for (const owner of owners) await expirePostgresCredits(database, owner.user_id, now)
    })
  } }
}
