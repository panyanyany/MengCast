import type { VideoBalance } from './video-balance'

// 管理员失败、下架非系统错误；服务商账户错误与邮件重试阈值供共用业务复用。
export const EXCLUDED_FAILURES = ['admin_failed', 'content_removed']
export const PROVIDER_ACCOUNT_ERRORS = ['provider_not_configured', 'YIR_UNAUTHORIZED', 'YIR_INSUFFICIENT_BALANCE', 'YIR_SPEND_LIMIT_EXCEEDED', 'nanoapi_invalid_api_key', 'nanoapi_insufficient_balance', 'nanoapi_account_suspended']
export const EMAIL_STUCK_ATTEMPTS = 3

export interface HealthStats {
  generations: { finished: number; failed: number; topErrors: string | null }
  deadLetters: number
  providerAccount: { count: number; detail: string | null }
  backlog: number
  webhookFailures: { count: number; latest: string | null }
  paymentReview: { count: number; latest: string | null }
  emailFailures: number
  // 视频服务商余额；本次没查（每小时一次）、mock 或查不到时为 null
  providerBalance: VideoBalance | null
}

/** 各窗口由共用业务计算；since不覆盖backlogBefore，存储不接外部余额。 */
export interface HealthQueryWindows {
  generationSince: string
  deadLetterSince: string
  providerAccountSince: string
  backlogBefore: string
  webhookSince: string
  reviewSince: string
  emailSince: string
  emailStuckAttempts: number
}
export type HealthDatabaseStats = Omit<HealthStats, 'providerBalance'>
/** 十项普通查询不提供跨查询事务快照承诺。 */
export interface HealthQueryStore {
  readHealthStats(windows: HealthQueryWindows): Promise<HealthDatabaseStats>
}
