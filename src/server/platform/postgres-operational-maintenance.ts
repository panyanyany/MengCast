import type { Pool } from 'pg'
import { runHealthCheck, type HealthDependencies } from '../alerts'
import { runNotificationCron, runTakedownReminders } from '../notifications'
import type { EmailConfiguration } from '../email'
import { fetchVideoBalance, type VideoBalanceConfiguration } from '../video-balance'
import { createPostgresHealthQueryStore } from './database/health-query-store'
import { createNativeNotifications } from './native-notifications'
import { createRedisAlertDedupe } from './redis-cache'
import type { ApiRedis } from './redis-api'

export interface PostgresOperationalConfiguration {
  email: EmailConfiguration
  adminEmails: string
  chatWebhookUrl: string | undefined
  video: VideoBalanceConfiguration
}

/** 只组合成熟PG指标/通知与Redis原子去重；连接生命周期由宿主持有。 */
export function createPostgresOperationalMaintenance(pool: Pool, redis: ApiRedis, project: string,
  configuration: PostgresOperationalConfiguration) {
  const notifications = createNativeNotifications(pool, configuration)
  const health: HealthDependencies = {
    healthStore: createPostgresHealthQueryStore(pool), email: notifications.email,
    adminEmails: notifications.adminEmails, dedupe: createRedisAlertDedupe(redis, project),
    chat: { enabled: Boolean(configuration.chatWebhookUrl), post: notifications.chat },
    balance: () => fetchVideoBalance(configuration.video),
  }
  return { notifications, health,
    healthCheck: (options: { now?: number; since?: string } = {}) => runHealthCheck(health, options),
    remindTakedown: (options: { now?: number; takedownId?: string } = {}) => runTakedownReminders(notifications, options),
    // 提醒错误沿现safely边界记录，真实发件箱补发/清理故障仍抛给宿主。
    runNotifications: () => runNotificationCron(notifications),
  }
}
