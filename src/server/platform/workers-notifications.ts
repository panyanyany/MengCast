import * as notifications from '../notifications'
import type { NotificationDependencies } from '../notifications'
import { adminEmails } from '../auth'
import { postChatMessage } from '../chat-notify'
import { createD1NotificationQueryStore } from './database/notification-query-store'
import { createWorkersEmailDependencies } from './workers-email'

/** Workers入口显式装配查询、发件箱、管理员及聊天；已提供的能力保持原对象。 */
export function resolveNotificationDependencies(input: Env | NotificationDependencies): NotificationDependencies {
  if ('query' in input) return input
  return {
    query: createD1NotificationQueryStore(input.DB),
    email: createWorkersEmailDependencies(input),
    adminEmails: () => adminEmails(input),
    chat: async text => { if (input.PAYMENT_NOTIFY_WEBHOOK_URL) await postChatMessage(input.PAYMENT_NOTIFY_WEBHOOK_URL, text) },
  }
}

type Tail<T extends unknown[]> = T extends [unknown, ...infer R] ? R : never

/** 默认Workers调用与显式能力调用共用同一通知业务。 */
export function adminAlerts(source: Env | NotificationDependencies, ...args: Tail<Parameters<typeof notifications.adminAlerts>>) {
  return notifications.adminAlerts(resolveNotificationDependencies(source), ...args)
}

/** 默认Workers调用与显式能力调用共用同一通知业务。 */
export function notifyGenerationFinished(source: Env | NotificationDependencies, ...args: Tail<Parameters<typeof notifications.notifyGenerationFinished>>) {
  return notifications.notifyGenerationFinished(resolveNotificationDependencies(source), ...args)
}

/** 默认Workers调用与显式能力调用共用同一通知业务。 */
export function notifyOrderPaid(source: Env | NotificationDependencies, ...args: Tail<Parameters<typeof notifications.notifyOrderPaid>>) {
  return notifications.notifyOrderPaid(resolveNotificationDependencies(source), ...args)
}

/** 默认Workers调用与显式能力调用共用同一通知业务。 */
export function notifyTakedownCreated(source: Env | NotificationDependencies, ...args: Tail<Parameters<typeof notifications.notifyTakedownCreated>>) {
  return notifications.notifyTakedownCreated(resolveNotificationDependencies(source), ...args)
}

/** 默认Workers调用与显式能力调用共用同一通知业务。 */
export function notifyTakedownResolved(source: Env | NotificationDependencies, ...args: Tail<Parameters<typeof notifications.notifyTakedownResolved>>) {
  return notifications.notifyTakedownResolved(resolveNotificationDependencies(source), ...args)
}

/** 默认Workers调用与显式能力调用共用同一通知业务。 */
export function notifyContactMessage(source: Env | NotificationDependencies, ...args: Tail<Parameters<typeof notifications.notifyContactMessage>>) {
  return notifications.notifyContactMessage(resolveNotificationDependencies(source), ...args)
}

/** 默认Workers调用与显式能力调用共用同一通知业务。 */
export function runTakedownReminders(source: Env | NotificationDependencies, ...args: Tail<Parameters<typeof notifications.runTakedownReminders>>) {
  return notifications.runTakedownReminders(resolveNotificationDependencies(source), ...args)
}

/** 默认Workers调用与显式能力调用共用同一通知业务。 */
export function runNotificationCron(source: Env | NotificationDependencies, ...args: Tail<Parameters<typeof notifications.runNotificationCron>>) {
  return notifications.runNotificationCron(resolveNotificationDependencies(source), ...args)
}
