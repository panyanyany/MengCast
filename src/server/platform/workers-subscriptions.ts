import * as subscriptions from '../subscriptions'
import type { SubscriptionAccountStore } from '../subscription-account-store'
import type { SubscriptionGrantDependencies } from '../subscription-grants'
import { createD1SubscriptionAccountStore } from './database/subscription-account-store'
import { createPaymentStore } from './database/payment-store'

/** 旧D1维护入口只在平台层转换为共用账户能力。 */
export function liveSubscription(source: D1Database | SubscriptionAccountStore, userId: string, now?: string) {
  return subscriptions.liveSubscription('live' in source ? source : createD1SubscriptionAccountStore(source), userId, now)
}

/** 默认Workers补发使用同一持久化发放合同。 */
export function grantDueSubscriptions(source: Env | SubscriptionGrantDependencies, options: { now?: number; userId?: string } = {}) {
  return subscriptions.grantDueSubscriptions('store' in source ? source : { store: createPaymentStore({ backend: 'd1', database: source.DB }) }, options)
}
