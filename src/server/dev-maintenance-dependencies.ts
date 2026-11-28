import type { BillingQueryStore } from './billing-query-store'
import type { DevEmailQueryStore } from './dev-email-query-store'
import type { grantDueSubscriptions } from './subscriptions'
import type { runMediaRetention } from './media-retention'
import type { reconcilePendingOrders } from './reconcile'
import type { runTakedownReminders } from './notifications'
import type { runHealthCheck } from './alerts'
import type { BackupSummary } from './backup-contract'

/** 十个开发动作必须完整提供；没有可选能力或成功占位实现。 */
export interface DevMaintenanceDependencies {
  billing: Pick<BillingQueryStore, 'balance'>
  emails: DevEmailQueryStore
  grantSubscriptions(options: { now: number; userId: string }): ReturnType<typeof grantDueSubscriptions>
  sweepMedia(options: { now: number; userId: string }): ReturnType<typeof runMediaRetention>
  expireCredits(userId: string, now: string): Promise<void>
  remindTakedown(options: { now: number; takedownId: string }): ReturnType<typeof runTakedownReminders>
  failOwnedGeneration(userId: string, generationId: string): Promise<boolean>
  finishOwnedMock(userId: string, generationId: string, polls: number): Promise<void>
  reconcile(options: { now: number; userId: string }): ReturnType<typeof reconcilePendingOrders>
  health(options: { since?: string }): ReturnType<typeof runHealthCheck>
  backup(): Promise<BackupSummary>
}

/** 部署策略固定，连接地址由宿主逐Request解析。 */
export interface DevMaintenancePolicy {
  production: boolean
  trustedClientIp(request: Request): string | null
}
