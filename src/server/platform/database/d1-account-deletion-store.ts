import { AccountDeletionConflictError, type AccountDeletionIdentity, type AccountDeletionStore } from '../../accounts/deletion-store'
import { clawbackStatements } from '../../credits'
import { ApiError } from '../../util'
import { isCheckViolation } from './errors'

const renewable = "SELECT 1 FROM subscriptions WHERE user_id=? AND status IN ('active','past_due') AND cancel_at_period_end=0"

/** 预检只允许开始清媒体，最终资格仍由同批断言证明。 */
export function createD1AccountDeletionStore(db: D1Database): AccountDeletionStore {
  return {
    async preflight(userId) {
      const user = await db.prepare('SELECT id,email,google_sub,status FROM users WHERE id=?').bind(userId).first<AccountDeletionIdentity>()
      if (!user || user.status !== 'active') throw new ApiError(403, 'account_disabled')
      if (await db.prepare(renewable).bind(userId).first()) throw new ApiError(409, 'subscription_active')
      return user
    },
    async commit({ expected, emailHash, now }) {
      const id = expected.id
      // 必须在实际批次重验身份及全部订阅，不能用媒体清理前的预读代替。
      const proof = db.prepare(`INSERT INTO account_guard(ok) SELECT EXISTS
        (SELECT 1 FROM users WHERE id=?1 AND email IS ?2 AND google_sub IS ?3 AND status='active' AND status IS ?4)
        AND NOT EXISTS (SELECT 1 FROM subscriptions WHERE user_id=?1 AND status IN ('active','past_due') AND cancel_at_period_end=0)`)
        .bind(id,expected.email,expected.google_sub,expected.status)
      try {
        await db.batch([
          proof, db.prepare('DELETE FROM account_guard'),
          // 同批退休计划并清敏感输入；保留远端收据，不随业务源删除。
          db.prepare(`UPDATE generation_submissions SET endpoint=NULL,raw_body=NULL,continuation_body=NULL,
            result_meta=NULL,retired_at=?,updated_at=? WHERE user_id=? AND retired_at IS NULL`).bind(now,now,id),
          // Files责任先退休再删除来源；保留token、远端ID及有效期供迟到事实核对。
          db.prepare(`UPDATE generation_scene_files SET file_name=NULL,media_type=NULL,byte_length=NULL,
            sha256=NULL,raw_body=NULL,ready_checked_at=NULL,retired_at=?,updated_at=?
            WHERE user_id=? AND retired_at IS NULL`).bind(now,now,id),
          db.prepare('DELETE FROM generations WHERE user_id=?').bind(id),
          db.prepare('DELETE FROM uploads WHERE user_id=?').bind(id),
          db.prepare('DELETE FROM email_outbox WHERE user_id=?').bind(id),
          // JS 合法安全整数范围内全部回收，不能沿用固定十亿上限。
          ...clawbackStatements(db, { userId: id, maxAmount: Number.MAX_SAFE_INTEGER,
            reason: 'account_deleted', idempotencyKey: `account_deleted:${id}` }, now),
          db.prepare("UPDATE users SET email=?,name=NULL,avatar_url=NULL,google_sub=NULL,status='deleted' WHERE id=?")
            .bind(`deleted+${id}@deleted.invalid`,id),
          db.prepare('INSERT INTO deleted_accounts(email_hash,deleted_at) VALUES (?,?) ON CONFLICT(email_hash) DO NOTHING').bind(emailHash,now),
          db.prepare('DELETE FROM sessions WHERE user_id=?').bind(id),
        ])
      } catch (error) {
        if (isCheckViolation(error, 'account_snapshot_guard')) throw new AccountDeletionConflictError()
        throw error
      }
    },
  }
}
