import type { PoolClient } from 'pg'
import { AccountDeletionConflictError, type AccountDeletionIdentity, type AccountDeletionStore } from '../../accounts/deletion-store'
import { ApiError } from '../../util'
import { lockAccountIdentities } from './account-identity-locks'
import { lockPostgresAccounts } from './account-locks'
import type { RuntimeDatabase } from './contracts'
import { applyPostgresClawback } from './postgres-expiry'
import { withPostgresTransaction } from './postgres-transactions'

/** 全部有效自动续费订阅均会阻止注销，不只检查最新一条。 */
async function renewable(db: RuntimeDatabase, id: string) {
  return Boolean(await db.first("SELECT 1 FROM subscriptions WHERE user_id=$1 AND status IN ('active','past_due') AND cancel_at_period_end=0 LIMIT 1", [id]))
}

/** 注销与注册共用邮箱身份锁，再取得账户账务锁，杜绝注销哈希尚未写入的重注册间隙。 */
export function createPostgresAccountDeletionStore(pool: { connect(): Promise<PoolClient> }): AccountDeletionStore {
  return {
    preflight(userId) {
      return withPostgresTransaction(pool, async db => {
        const user = await db.first<AccountDeletionIdentity>('SELECT id,email,google_sub,status FROM users WHERE id=$1', [userId])
        if (!user || user.status !== 'active') throw new ApiError(403, 'account_disabled')
        if (await renewable(db, userId)) throw new ApiError(409, 'subscription_active')
        return user
      })
    },
    commit({ expected, emailHash, now }) {
      return withPostgresTransaction(pool, async db => {
        await lockAccountIdentities(db, [`email:${expected.email}`])
        // 先确认存在以提供受控冲突，再按统一规则锁定账户；锁后仍须重新核验。
        if (!await db.first('SELECT id FROM users WHERE id=$1', [expected.id])) throw new AccountDeletionConflictError()
        await lockPostgresAccounts(db, [expected.id])
        const user = await db.first<AccountDeletionIdentity>('SELECT id,email,google_sub,status FROM users WHERE id=$1', [expected.id])
        if (!user || user.status !== 'active' || user.status !== expected.status || user.email !== expected.email
          || user.google_sub !== expected.google_sub || await renewable(db, expected.id)) throw new AccountDeletionConflictError()
        // 与下架捕获统一上传→生成锁顺序；资格复核后按编号锁齐本人上传，避免反向锁环。
        await db.query('SELECT id FROM uploads WHERE user_id=$1 ORDER BY id FOR UPDATE', [expected.id])
        // 账户→上传→生成→提交计划，与提交/回执写回共用锁序，不能先锁计划再倒取来源。
        await db.query('SELECT id FROM generations WHERE user_id=$1 ORDER BY id FOR UPDATE', [expected.id])
        await db.query('SELECT generation_id,stage FROM generation_submissions WHERE user_id=$1 ORDER BY generation_id,stage FOR UPDATE', [expected.id])
        // 沿账户→上传→生成→提交计划→Files锁序；上一步锁齐全部stage，包含scene。
        await db.query('SELECT generation_id FROM generation_scene_files WHERE user_id=$1 ORDER BY generation_id FOR UPDATE', [expected.id])
        await db.execute(`UPDATE generation_submissions SET endpoint=NULL,raw_body=NULL,continuation_body=NULL,
          result_meta=NULL,retired_at=$1,updated_at=$1 WHERE user_id=$2 AND retired_at IS NULL`, [now,expected.id])
        // 清敏感下载metadata和ready证明，保留唯一注册身份、远端事实及原phase。
        await db.execute(`UPDATE generation_scene_files SET file_name=NULL,media_type=NULL,byte_length=NULL,
          sha256=NULL,raw_body=NULL,ready_checked_at=NULL,retired_at=$1,updated_at=$1
          WHERE user_id=$2 AND retired_at IS NULL`, [now,expected.id])
        for (const table of ['generations', 'uploads', 'email_outbox']) await db.execute(`DELETE FROM ${table} WHERE user_id=$1`, [expected.id])
        await applyPostgresClawback(db, { userId: expected.id, maxAmount: Number.MAX_SAFE_INTEGER,
          reason: 'account_deleted', idempotencyKey: `account_deleted:${expected.id}` }, now)
        await db.execute("UPDATE users SET email=$1,name=NULL,avatar_url=NULL,google_sub=NULL,status='deleted' WHERE id=$2",
          [`deleted+${expected.id}@deleted.invalid`, expected.id])
        await db.execute('INSERT INTO deleted_accounts(email_hash,deleted_at) VALUES ($1,$2) ON CONFLICT(email_hash) DO NOTHING', [emailHash, now])
        await db.execute('DELETE FROM sessions WHERE user_id=$1', [expected.id])
      })
    },
  }
}
