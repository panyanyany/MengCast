/** 时间边界由HTTP入口统一计算；存储只返回数据库事实，不读取环境配置。 */
export interface AdminStatsWindow { since7d: string; since30d: string; now: string }
export interface AdminRevenue { currency: string; orders: number; cents: number; refunded_cents: number }
export interface AdminStats {
  users: number
  newUsers7d: number
  revenue: AdminRevenue[]
  revenue30d: AdminRevenue[]
  generations: Array<{ status: string; n: number }>
  outstandingCredits: number
  openMessages: number
  failedPaymentEvents: number
  openTakedowns: number
  overdueTakedowns: number
  failedEmails: number
  generationCost30d: { videos: number; costCents: number; creditsUsed: number }
  revenuePerCreditCents: number | null
}
/** 普通多查询聚合不承诺同一财务快照；未知数据库异常由调用边界处理。 */
export interface AdminStatsStore { readStats(window: AdminStatsWindow): Promise<AdminStats> }
