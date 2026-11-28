import type { LedgerEntry } from './domain/ledger'

export interface RedeemCodeRow {
  code: string
  batch_id: string
  credits: number
  max_uses: number
  used_count: number
  credit_valid_days: number | null
  expires_at: string | null
  note: string
  disabled_at: string | null
}
export interface RedeemCommand { userId: string; code: string; now: string }
export interface RedeemSnapshot { row: RedeemCodeRow | null; redeemed: boolean }
export interface RedeemResult { credits: number; expiresAt: string | null }
export interface RedeemPlan { result: RedeemResult; ledger: LedgerEntry }

/** 平台在账户与兑换资格锁定后使用共用政策，兑换次数和账务共同提交。 */
export interface RedeemStore {
  redeem(command: RedeemCommand): Promise<RedeemResult>
}
