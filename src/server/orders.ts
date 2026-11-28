import { processRiskEvent, type PaymentRiskDependencies } from './order-risk'
import { processSubscriptionRenewal } from './order-subscription-renewal'
import { processSubscriptionState } from './order-subscription-state'
import { processSubscriptionStart } from './order-subscription-start'

import { processOneTimePayment, type OneTimePaymentDependencies } from './order-payment'
import type { PaymentEvent, PaymentProviderId } from './payments/types'
import type { OrderRow } from './domain/rows'
import { ApiError, nowIso } from './util'

import { processOrderRefund } from './order-refund'
import type { RefundStore } from './payments/refund-store'
import { isPaymentEventConflict } from './platform/database/errors'
export { planRefund, type RefundInput } from './order-refund-policy'

export { checkPaidEvent } from './order-payment-helpers'

// orphan：paid 事件找不到本站订单；mismatch：paid 事件和订单的金额、币种或商品对不上，没有入账。
// 两者都返回 200（多个站可能共用一个商户号，返回 5xx 会让支付商对别站的事件无限重试），由健康检查告警后人工处理
export type FulfillmentResult = {
  status: 'processed' | 'duplicate' | 'ignored' | 'orphan' | 'mismatch'
  orderId: string | null
  credits?: number
  note?: string
}
import type { PaymentEventRecord } from './payments/fulfillment-store'

/** 付款入口显式接收宿主能力，业务不推断默认数据库。 */
export interface PaymentEventDependencies extends OneTimePaymentDependencies { refunds?: RefundStore; risk?: Omit<PaymentRiskDependencies, 'store'> }

// 事件键和业务账务键分别防止同事件及不同事件重复入账。
export async function processPaymentEvent(
  dependencies: PaymentEventDependencies,
  provider: PaymentProviderId,
  event: PaymentEvent,
  rawPayload: string,
): Promise<FulfillmentResult> {
  if (event.kind === 'disputed' || event.kind === 'fraud_warning') {
    if (!dependencies.risk) throw new Error('Payment risk dependencies are required')
    return processRiskEvent({ ...dependencies.risk, store: dependencies.store },provider,event,rawPayload)
  }
  if (event.kind === 'paid') return event.subscription
    ? processSubscriptionStart({ ...dependencies, renew: (payment, charge, subscription) => processSubscriptionRenewal(dependencies, provider, payment, charge, subscription, rawPayload) }, provider, event, event.subscription, rawPayload)
    : processOneTimePayment(dependencies, provider, event, rawPayload)
  if (event.kind === 'refunded') {
    if (!dependencies.refunds) throw new Error('Native payment refund store is required')
    return processOrderRefund({ refunds: dependencies.refunds, eventStore: dependencies.store }, provider, event, rawPayload)
  }
  if (event.kind === 'subscription') return processSubscriptionState(dependencies, provider, event, rawPayload)
  const { store } = dependencies
  const seen = await store.seen(provider, event.eventId)
  if (seen && seen !== 'failed') return { status: 'duplicate', orderId: null }
  let orderId: string | null = null
  const record = (status: PaymentEventRecord['status'], error: string | null): PaymentEventRecord => ({
    provider, eventId: event.eventId, eventType: event.eventType, orderId, status, error, payload: rawPayload, now: nowIso(),
  })
  try {
    const order = event.kind === 'failed' ? await store.findOrder(provider, event) : null
    orderId = order?.id ?? null
    if (order) {
      await store.failPendingOrder({ order, event: record('processed', null) })
      return { status: 'processed', orderId }
    }
    const note = event.kind === 'ignored' ? 'unhandled event type' : 'order not found'
    await store.commit({ kind: 'event', accountIds: [], event: record('ignored', note) })
    return { status: 'ignored', orderId, note }
  } catch (error) {
    // 只有完整事件唯一约束及已完成记录共同证明并发重放。
    if (isPaymentEventConflict(error)) {
      let completed: string | null = null
      try { completed = await store.seen(provider, event.eventId) } catch { /* 诊断失败保留原始约束异常。 */ }
      if (completed && completed !== 'failed') return { status: 'duplicate', orderId }
    }
    try { await store.recordFailure(record('failed', error instanceof Error ? error.message : String(error))) } catch {
      // 日志写入失败不能覆盖业务原始错误和堆栈。
    }
    throw error
  }
}

// 后台"仅记账"退款的幂等键（与退款 webhook 共用 order_refund:<orderId>:<key>）：
// - mock 订单没有退款单号，由当前已退金额派生：并发连点拿到同一个键不会重复扣，下一笔部分退款又能拿到新键
// - 真实支付商订单必须填支付商退款单号（Dodo refund_id / Waffo REF_ / Stripe re_），webhook 迟到时不会重复回收积分
// - Waffo 的 webhook 用 REF_ 退款单号；误填 TKT_ 工单号会和迟到的 webhook 各扣一次
export function localRefundKey(order: Pick<OrderRow, 'provider' | 'refunded_amount_cents'>, refundId: string | undefined, amountCents: number) {
  const id = refundId?.trim()
  if (order.provider === 'mock') return id || `admin:${order.refunded_amount_cents}:${amountCents}`
  if (!id) throw new ApiError(400, 'refund_id_required')
  if (order.provider === 'waffo' && !id.startsWith('REF_')) throw new ApiError(400, 'invalid_refund_id')
  if (order.provider === 'stripe' && !id.startsWith('re_')) throw new ApiError(400, 'invalid_refund_id')
  return id
}

// 支付商退款规则，超出后 API 直接拒绝；提前拦截给出明确错误码：
// - Waffo：支付后 14 天内，每笔支付只能有一次退款（可部分），第二次返回 409。已退过还要再退只能线下处理，再用"仅记账"补登
// - Dodo：支付后 30 天内，可多次部分退款（同一时间只能有一笔处理中）https://docs.dodopayments.com/features/transactions/refunds
// - Stripe：没有固定期限，可多次部分退款；从 Stripe 余额扣，余额不足时挂起为 pending，等 succeeded 的 webhook 再回收积分 https://docs.stripe.com/refunds
const REFUND_WINDOW_DAYS: Record<string, number> = { waffo: 14, dodo: 30 }
export function assertProviderRefundAllowed(order: Pick<OrderRow, 'provider' | 'refunded_amount_cents' | 'paid_at'>, now = Date.now()) {
  if (order.provider === 'waffo' && order.refunded_amount_cents > 0) throw new ApiError(409, 'waffo_refund_exists')
  const days = REFUND_WINDOW_DAYS[order.provider]
  if (days && order.paid_at && now - Date.parse(order.paid_at) > days * 86400_000) throw new ApiError(409, 'refund_window_expired')
}
