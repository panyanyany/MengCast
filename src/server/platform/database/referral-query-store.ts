import { ReferralCodeCollisionError, type ReferralQueryStore } from '../../referral-query-store'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** 只识别单列邀请码身份，触发器或其它 users 唯一约束不得重试。 */
function codeCollision(error: unknown) {
  if (!error || typeof error !== 'object') return false
  const failure = error as { code?: unknown; table?: unknown; constraint?: unknown; message?: unknown }
  if (failure.code === '23505') return failure.table === 'users' && failure.constraint === 'idx_users_referral_code'
  return typeof failure.message === 'string' &&
    /^(?:D1_ERROR: )?UNIQUE constraint failed: users\.referral_code(?:: SQLITE_CONSTRAINT(?: \(extended: SQLITE_CONSTRAINT_UNIQUE\))?)?$/.test(failure.message)
}

/** 仅对固定认领和汇总 SQL 选择原生参数标记，不接受业务 SQL 改写。 */
function createStore(db: RuntimeDatabase, marker: '?' | '$1'): ReferralQueryStore {
  const userMarker = marker === '?' ? '?' : '$2'
  async function findCode(userId: string) {
    const row = await db.first<{ referral_code: string | null }>(`SELECT referral_code FROM users WHERE id=${marker}`, [userId])
    if (!row) throw new Error(`user not found: ${userId}`)
    return row.referral_code
  }
  return {
    async claimCode(userId, candidate) {
      const existing = await findCode(userId)
      if (existing) return existing
      let row: { referral_code: string } | null
      try {
        row = await db.first(`UPDATE users SET referral_code=${marker} WHERE id=${userMarker} AND referral_code IS NULL RETURNING referral_code`, [candidate, userId])
      } catch (error) {
        if (codeCollision(error)) throw new ReferralCodeCollisionError(error)
        throw error
      }
      if (row) return row.referral_code
      // 条件更新零行表示并发赢家或账户消失；必须重读，不能盲目再写。
      const winner = await findCode(userId)
      if (!winner) throw new Error('Referral code was not assigned')
      return winner
    },
    async summary(userId) {
      const row = await db.first<{ invited: number | string; rewarded: number | string; credits: number | string }>(`SELECT COUNT(*) AS invited,
        COALESCE(SUM(CASE WHEN status='rewarded' THEN 1 ELSE 0 END),0) AS rewarded,
        COALESCE(SUM(CASE WHEN status='rewarded' THEN reward_credits ELSE 0 END),0) AS credits
        FROM referrals WHERE inviter_id=${marker}`, [userId])
      if (!row) throw new Error('Referral aggregate row is missing')
      // PG 的 COUNT/SUM 返回 bigint 字符串；对外统一具体数字，不将协议缺行兜底为空集合。
      return { invited: Number(row.invited), rewarded: Number(row.rewarded), credits: Number(row.credits) }
    },
  }
}

/** D1 条件 UPDATE 原子认领，RETURNING 直接提供本次赢家。 */
export function createD1ReferralQueryStore(db: D1Database): ReferralQueryStore {
  return createStore(createD1Database(db), '?')
}

/** PG 单行 UPDATE 自带行锁，等待后会重验 IS NULL，无需额外身份锁。 */
export function createPostgresReferralQueryStore(connection: PostgresConnection): ReferralQueryStore {
  return createStore(createPostgresDatabase(connection), '$1')
}
