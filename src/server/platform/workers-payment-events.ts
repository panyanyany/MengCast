import { createDisputeStore } from './database/dispute-store'
import { requestRiskRefund } from '../payments/risk-refund'
import { notifyDispute } from '../notifications'
import { resolveNotificationDependencies } from './workers-notifications'
import { site } from '#/config/site'
import { notifyOrderPaid } from './workers-notifications'
import { expectedProductId } from '../order-payment-helpers'
import { processPaymentEvent, type PaymentEventDependencies } from '../orders'
import type { RefundInput } from '../order-refund-policy'
import type { OrderRow } from '../domain/rows'
import type { PaymentEvent, PaymentProviderId } from '../payments/types'
import { getSettings } from './workers-settings'
import { nowIso } from '../util'
import { createPaymentStore } from './database/payment-store'
import { createD1RefundStore } from './database/d1-refund-store'

/** Workers 在宿主边界装配 D1、设置和通知，统一业务入口不接收 Env。 */
export function createWorkersPaymentDependencies(env: Env): PaymentEventDependencies {
  return {
    risk: { disputes: createDisputeStore({ backend: 'd1',database: env.DB }),
      requestFraudRefund: (order,key) => requestRiskRefund(env,order,key),
      notifyRisk: input => notifyDispute(resolveNotificationDependencies(env), input) },
    store: createPaymentStore({ backend: 'd1', database: env.DB }), siteDomain: site.domain,
    expectedProductId: (provider, id) => expectedProductId(env, provider, id),
    referralCredits: async () => (await getSettings(env)).referralRewardCredits,
    notifyPaid: orderId => notifyOrderPaid(env, orderId), refunds: createD1RefundStore(env.DB),
  }
}

/** 兼容 Workers 调用方；所有事件仍经 orders 的唯一处理入口落库。 */
export function processWorkersPaymentEvent(env: Env, provider: PaymentProviderId, event: PaymentEvent, raw: string) {
  return processPaymentEvent(createWorkersPaymentDependencies(env), provider, event, raw)
}

/** 历史 D1 退款调用保留不可退返回值，原始存储错误继续抛出。 */
export async function refundOrder(db: D1Database, order: OrderRow, refund: RefundInput) {
  if (order.status !== 'paid') return false
  const result = await createD1RefundStore(db).refund({ orderId: order.id, refund, now: nowIso() })
  return result.status === 'processed'
}
