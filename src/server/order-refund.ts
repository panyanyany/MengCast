import { isPaymentEventConflict } from './platform/database/errors'
import type { RefundStore } from './payments/refund-store'
import type { PaymentEventRecord, PaymentFulfillmentStore } from './payments/fulfillment-store'
import type { PaymentEvent, PaymentProviderId } from './payments/types'
import type { FulfillmentResult } from './orders'
import { nowIso } from './util'

export interface OrderRefundDependencies { refunds: RefundStore; eventStore: PaymentFulfillmentStore }

/** 公共退款规则；锁后规划、账务、邀请奖励和事件由原生存储原子提交。 */
export async function processOrderRefund(deps: OrderRefundDependencies, provider: PaymentProviderId, event: Extract<PaymentEvent, { kind: 'refunded' }>, payload: string): Promise<FulfillmentResult> {
  const { refunds } = deps
  const seen = await refunds.seen(provider, event.eventId)
  if (seen && seen !== 'failed') return { status: 'duplicate', orderId: null }
  let orderId: string | null = null
  const record = (status: PaymentEventRecord['status'], error: string | null = null): PaymentEventRecord => ({ provider, eventId: event.eventId, eventType: event.eventType, orderId, status, error, payload, now: nowIso() })
  try {
    const order = await refunds.findOrder(provider, event)
    orderId = order?.id ?? null
    if (!order) {
      await deps.eventStore.commit({ kind: 'event', accountIds: [], event: record('ignored', 'order not found') })
      return { status: 'ignored', orderId, note: 'order not found' }
    }
    // 支付号可能指向续费订单；事件必须登记实际订单，不能沿用首单 metadata。
    return await refunds.refund({ orderId: order.id, now: nowIso(), event: record('processed'), refund: {
      refundKey: event.refundId ?? event.eventId, amountCents: event.refundAmountCents,
      originalAmountCents: event.originalAmountCents, note: 'provider refund',
    } })
  } catch (error) {
    if (isPaymentEventConflict(error)) {
      let completed: string | null = null
      try { completed = await refunds.seen(provider, event.eventId) } catch { /* 诊断读取失败不能覆盖原始约束错误。 */ }
      if (completed && completed !== 'failed') return { status: 'duplicate', orderId }
    }
    try { await refunds.recordFailure(record('failed', error instanceof Error ? error.message : String(error))) } catch {
      // 故障记录失败不能替换主异常；成功事件由存储层禁止覆盖。
    }
    throw error
  }
}
