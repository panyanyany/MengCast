import { EMAIL_STUCK_ATTEMPTS, type HealthStats } from './health-query-store'
import { sendEmails, type EmailDependencies } from './email'
import type { HealthQueryStore } from './health-query-store'
import type { AlertDedupeCapability } from './platform/cache'
import { alertChatText, type TemplateParams } from './email-templates'
import type { VideoBalance } from './video-balance'

export { PROVIDER_ACCOUNT_ERRORS } from './health-query-store'
export type { HealthStats } from './health-query-store'

/** 告警完整依赖显式注入；聊天关闭也必须提供明确配置，不能隐式回退Env。 */
export interface HealthDependencies {
  healthStore: HealthQueryStore
  email: EmailDependencies
  adminEmails(): string[]
  dedupe: AlertDedupeCapability
  chat: { enabled: boolean; post(text: string): Promise<void> }
  balance(): Promise<VideoBalance | null>
}

// 健康检查（Cron 每 5 分钟）：统计最近一段时间的异常，超过阈值就给 ADMIN_EMAILS 发告警邮件，同时写 console.error。
// 同类告警同桶的稳定dedupe_key只保证一条发件箱记录，租约过期仍可能重复外部发送。
// 问题持续存在时下一个时间桶再提醒。发信故障以 Workers 日志里的 [alert] 为准。
// 聊天显式声明去重能力：Workers KV仅最佳努力，重叠可能重复；认领后发送失败本桶不重试。

export const ALERT_BUCKET_HOURS = 6

export const ALERT_RULES = {
  // 最近 1 小时完成的任务里失败 ≥ 3 个且占比 ≥ 30%（零星失败、大流量下的个别失败不报）
  generation_failures: { windowMinutes: 60, min: 3, minRate: 0.3 },
  // 最近 1 小时有任务因队列消息重试耗尽被判失败（error_code = dead_letter）
  dead_letter: { windowMinutes: 60, min: 1 },
  // 最近 1 小时有任务因服务商账户问题失败（PROVIDER_ACCOUNT_ERRORS）
  provider_account: { windowMinutes: 60, min: 1 },
  // 视频服务商余额低于 lowUsd（美元）：Cron 每小时查一次余额（UTC 整点那次），不等任务失败。后台“测试连接”也用这个阈值提示
  provider_balance: { windowMinutes: 60, lowUsd: 10 },
  // 创建超过 30 分钟仍未完成（jobs.ts 45 分钟时判超时退款）
  job_backlog: { windowMinutes: 30, min: 1 },
  // 最近 24 小时有处理失败、且之后没有重放成功的支付回调：用户可能付了款没到账
  payment_webhook: { windowMinutes: 24 * 60, min: 1 },
  // 最近 24 小时有付了款但没入账的回调：找不到订单（orphan），或金额、币种、商品和订单对不上（mismatch，订单补单或退款后不再计入）
  payment_review: { windowMinutes: 24 * 60, min: 1 },
  // 最近 6 小时创建的邮件（不含告警邮件）里最终失败、或重试 ≥ 3 次仍未发出的 ≥ 3 封（完整重试约 3.3 小时）
  email_failures: { windowMinutes: 6 * 60, min: 3 },
  // D1 每日备份当天连续失败 3 次（src/server/backup.ts 直接发，不经 evaluateHealth）
  backup_failed: { windowMinutes: 24 * 60, min: 3 },
} as const

export type AlertKind = keyof typeof ALERT_RULES
export type Alert = TemplateParams['admin_alert']

export function evaluateHealth(stats: HealthStats): Alert[] {
  const alert = (kind: AlertKind, count: number, extra: Partial<Alert> = {}): Alert => ({
    kind,
    count,
    total: null,
    windowMinutes: ALERT_RULES[kind].windowMinutes,
    detail: null,
    ...extra,
  })
  const alerts: Alert[] = []
  const { finished, failed, topErrors } = stats.generations
  const rate = ALERT_RULES.generation_failures
  if (failed >= rate.min && failed / finished >= rate.minRate) alerts.push(alert('generation_failures', failed, { total: finished, detail: topErrors }))
  if (stats.deadLetters >= ALERT_RULES.dead_letter.min) alerts.push(alert('dead_letter', stats.deadLetters))
  const account = stats.providerAccount
  if (account.count >= ALERT_RULES.provider_account.min) alerts.push(alert('provider_account', account.count, { detail: account.detail }))
  const balance = stats.providerBalance
  if (balance && balance.amount < ALERT_RULES.provider_balance.lowUsd) {
    alerts.push(alert('provider_balance', 1, { detail: `${balance.provider} 余额 ${balance.amount.toFixed(2)} ${balance.currency}` }))
  }
  if (stats.backlog >= ALERT_RULES.job_backlog.min) alerts.push(alert('job_backlog', stats.backlog))
  const webhooks = stats.webhookFailures
  if (webhooks.count >= ALERT_RULES.payment_webhook.min) alerts.push(alert('payment_webhook', webhooks.count, { detail: webhooks.latest }))
  const review = stats.paymentReview
  if (review.count >= ALERT_RULES.payment_review.min) alerts.push(alert('payment_review', review.count, { detail: review.latest }))
  if (stats.emailFailures >= ALERT_RULES.email_failures.min) alerts.push(alert('email_failures', stats.emailFailures))
  return alerts
}

// 时间桶编号（UTC，可读）：例如 2026-10-20T06 表示 06:00–12:00
export function alertBucket(now: number) {
  const size = ALERT_BUCKET_HOURS * 3600_000
  return new Date(Math.floor(now / size) * size).toISOString().slice(0, 13)
}

// 余额每小时只查一次：Cron 每 5 分钟跑一次，只在 UTC 分钟 < 5 的那次查（简单、无状态；Cron 偶尔漏跑一次就少查一小时）。
// 查询失败（网络错误、非 2xx）只记日志，不告警、不影响其他检查。
async function checkProviderBalance(deps: HealthDependencies, now: number): Promise<VideoBalance | null> {
  if (new Date(now).getUTCMinutes() >= 5) return null
  try {
    return await deps.balance()
  } catch (error) {
    console.error('[alert] provider balance check failed', error instanceof Error ? error.message : String(error))
    return null
  }
}

// since：只给本地 e2e 用，把各统计窗口的起点固定到测试开始时刻，不受之前运行留下的数据影响
export async function collectHealthStats(deps: HealthDependencies, now: number, since?: string): Promise<HealthStats> {
  const start = (kind: AlertKind) => since ?? new Date(now - ALERT_RULES[kind].windowMinutes * 60_000).toISOString()
  const providerBalance = await checkProviderBalance(deps, now)
  const stats = await deps.healthStore.readHealthStats({
    generationSince: start('generation_failures'), deadLetterSince: start('dead_letter'), providerAccountSince: start('provider_account'),
    backlogBefore: new Date(now - ALERT_RULES.job_backlog.windowMinutes * 60_000).toISOString(),
    webhookSince: start('payment_webhook'), reviewSince: start('payment_review'), emailSince: start('email_failures'), emailStuckAttempts: EMAIL_STUCK_ATTEMPTS,
  })
  return { ...stats, providerBalance }
}

// 先取得本桶发送资格；原子性由具体能力声明，不能将KV当作互斥锁。
// 发送失败只记日志（不带地址，地址里有 token），不影响邮件和其他告警。
export async function notifyAlertChat(deps: HealthDependencies, alert: Alert, bucket: string) {
  if (!deps.chat.enabled) return
  try {
    const key = `alert_chat:${alert.kind}:${bucket}`
    // 先认领再发，失败不释放资格，保留既有同桶不重试规则。
    if (!await deps.dedupe.claim(key, (ALERT_BUCKET_HOURS + 1) * 3600)) return
    await deps.chat.post(alertChatText(alert))
  } catch (error) {
    console.error('[alert] chat notify failed', alert.kind, error instanceof Error ? error.message : String(error))
  }
}

export async function runHealthCheck(deps: HealthDependencies, options: { now?: number; since?: string } = {}) {
  const now = options.now ?? Date.now()
  const stats = await collectHealthStats(deps, now, options.since)
  const alerts = evaluateHealth(stats)
  const bucket = alertBucket(now)
  for (const alert of alerts) {
    console.error('[alert]', JSON.stringify(alert))
    await sendEmails(deps.email, deps.adminEmails().map(to => ({ key: `admin_alert:${alert.kind}:${bucket}:${to}`, to, locale: 'zh', template: 'admin_alert' as const, params: alert })))
    await notifyAlertChat(deps, alert, bucket)
  }
  return { stats, alerts, bucket }
}
