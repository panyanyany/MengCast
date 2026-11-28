export interface AdminReferralTotals { invited: number; rewarded: number; reversed: number; rejected: number; credits: number }
export interface AdminReferralLeader extends AdminReferralTotals { userId: string; email: string; code: string | null; lastAt: string }
export interface AdminReferralRecent {
  inviteeId: string; inviteeEmail: string; inviterId: string; inviterEmail: string; status: string
  rejectReason: string | null; orderId: string | null; credits: number | null; createdAt: string
}
/** 后台窗口统计保留原INNER JOIN与展示上限；普通多查询不承诺财务快照。 */
export interface AdminReferralQueryStore {
  readStats(since: string): Promise<{ leaders: AdminReferralLeader[]; recent: AdminReferralRecent[]; totals: AdminReferralTotals }>
}
