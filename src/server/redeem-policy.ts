import type { RedeemCodeRow, RedeemCommand, RedeemPlan, RedeemSnapshot } from './redeem-store'
import { ApiError } from './util'

/** 保持错误优先级：不可用码优先，其次本人重复，最后名额耗尽。 */
export function redeemRejection(row: RedeemCodeRow | null, redeemed: boolean, now: string): ApiError | null {
  if (!row || row.disabled_at || (row.expires_at && row.expires_at <= now)) return new ApiError(400, 'invalid_code')
  if (redeemed) return new ApiError(409, 'already_redeemed')
  if (row.used_count >= row.max_uses) return new ApiError(409, 'code_used_up')
  return null
}

/** 只决定兑换权益；时间及真实资格快照由原生事务提供。 */
export function planRedeem(command: RedeemCommand, snapshot: RedeemSnapshot): RedeemPlan {
  const rejection = redeemRejection(snapshot.row, snapshot.redeemed, command.now)
  if (rejection || !snapshot.row) throw rejection ?? new ApiError(400, 'invalid_code')
  const row = snapshot.row
  const expiresAt = row.credit_valid_days ? new Date(Date.parse(command.now) + row.credit_valid_days * 86400_000).toISOString() : null
  return { result: { credits: row.credits, expiresAt }, ledger: {
    userId: command.userId, delta: row.credits, reason: 'redeem', refId: command.code,
    idempotencyKey: `redeem:${command.code}:${command.userId}`, note: row.batch_id, expiresAt,
  } }
}
