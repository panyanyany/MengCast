import type { SubscriptionRow } from './domain/rows'

export interface SubscriptionCancelCommand {
  subscriptionId: string
  userId: string
  cancel: boolean
  now: string
}

/** 本人订阅访问与本地取消标记；外部支付商操作由业务服务负责。 */
export interface SubscriptionAccountStore {
  latest(userId: string): Promise<SubscriptionRow | null>
  live(userId: string, now: string): Promise<SubscriptionRow | null>
  setCancel(command: SubscriptionCancelCommand): Promise<SubscriptionRow | null>
}
