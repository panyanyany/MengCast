import * as alerts from '../alerts'
import type { HealthDependencies } from '../alerts'
import { adminEmails } from '../auth'
import { postChatMessage } from '../chat-notify'
import { fetchVideoBalance } from '../video-balance'
import { createBestEffortKvAlertDedupe } from './cloudflare-cache'
import { createD1HealthQueryStore } from './database/health-query-store'
import { createWorkersEmailDependencies } from './workers-email'

/** Workers告警只在宿主入口读取绑定，已提供的完整能力不被替换。 */
function healthDependencies(input: Env | HealthDependencies): HealthDependencies {
  if ('healthStore' in input) return input
  return {
    healthStore: createD1HealthQueryStore(input.DB),
    email: createWorkersEmailDependencies(input),
    adminEmails: () => adminEmails(input),
    dedupe: createBestEffortKvAlertDedupe(input.KV),
    chat: { enabled: Boolean(input.PAYMENT_NOTIFY_WEBHOOK_URL), post: text => postChatMessage(input.PAYMENT_NOTIFY_WEBHOOK_URL!, text) },
    balance: () => fetchVideoBalance(input),
  }
}

type Tail<T extends unknown[]> = T extends [unknown, ...infer R] ? R : never

/** 默认入口仍调用共用告警规则及发送边界。 */
export function collectHealthStats(input: Env | HealthDependencies, ...args: Tail<Parameters<typeof alerts.collectHealthStats>>) {
  return alerts.collectHealthStats(healthDependencies(input), ...args)
}

/** 默认入口仍调用共用告警规则及发送边界。 */
export function notifyAlertChat(input: Env | HealthDependencies, ...args: Tail<Parameters<typeof alerts.notifyAlertChat>>) {
  return alerts.notifyAlertChat(healthDependencies(input), ...args)
}

/** 默认入口仍调用共用告警规则及发送边界。 */
export function runHealthCheck(input: Env | HealthDependencies, ...args: Tail<Parameters<typeof alerts.runHealthCheck>>) {
  return alerts.runHealthCheck(healthDependencies(input), ...args)
}
