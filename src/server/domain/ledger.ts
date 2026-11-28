// 共用账务命令不包含数据库连接或SQL语句；各适配负责原子执行。
export type LedgerReason =
  | 'signup_bonus'
  | 'purchase'
  | 'generation'
  | 'generation_refund'
  | 'order_refund'
  | 'admin_adjust'
  | 'account_deleted'
  | 'expire'
  | 'redeem'
  | 'referral'
  | 'referral_refund'
  | 'subscription'
  | 'dispute'
  | 'dispute_won'

export interface LedgerEntry {
  userId: string
  delta: number
  reason: LedgerReason
  refId?: string | null
  idempotencyKey: string
  note?: string | null
  // 只对入账有效：批次到期时间（ISO），不填永不过期
  expiresAt?: string | null
}
