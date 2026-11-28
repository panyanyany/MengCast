export interface ReferralSummary {
  invited: number
  rewarded: number
  credits: number
}

/** 仅精确邀请码唯一索引冲突可恢复，最终失败仍抛原驱动 cause。 */
export class ReferralCodeCollisionError extends Error {
  constructor(cause: unknown) { super('Referral code collision', { cause }) }
}

/** 认领返回本账户最终赢家码；汇总只包含本人邀请，不暴露被邀请人身份。 */
export interface ReferralQueryStore {
  claimCode(userId: string, candidate: string): Promise<string>
  summary(userId: string): Promise<ReferralSummary>
}
