import { site } from '#/config/site'
import type { DisputeStore } from './payments/dispute-store'
import type { DisputedOrder } from './payments/dispute-policy'
import type { PaymentFulfillmentStore, PaymentEventRecord } from './payments/fulfillment-store'
import type { DisputeEvent, PaymentEvent, PaymentProviderId } from './payments/types'
import type { FulfillmentResult } from './orders'
import { nowIso } from './util'
import { isPaymentEventConflict } from './platform/database/errors'

export interface PaymentRiskDependencies {
  disputes: DisputeStore
  store: PaymentFulfillmentStore
  requestFraudRefund(order: DisputedOrder, key: string): Promise<string>
  notifyRisk(input: { orderId: string; stage: DisputeEvent['stage'] | 'fraud_warning'; key: string;
    order: DisputedOrder; credits: number; amountCents: number | null; reason: string | null; detail: string | null }): Promise<void>
}
/** 风险事件经唯一支付入口调用；事务负责去重，通知只在首次成功后执行。 */
export async function processRiskEvent(deps: PaymentRiskDependencies, provider: PaymentProviderId,
  event: DisputeEvent | Extract<PaymentEvent, { kind: 'fraud_warning' }>, payload: string): Promise<FulfillmentResult> {
  const record: PaymentEventRecord = { provider,eventId: event.eventId,eventType: event.eventType,
    orderId: null,status: 'processed',error: null,payload,now: nowIso() }
  try {
    const seen = await deps.store.seen(provider,event.eventId)
    if (seen && seen !== 'failed') return { status: 'duplicate',orderId: null }
    const order = await deps.disputes.findOrder(provider,event.providerPaymentId,event.orderId)
    record.orderId = order?.id ?? null
    let result: FulfillmentResult
    if (!order) {
      await deps.store.commit({ kind: 'event',accountIds: [],event: { ...record,status: 'ignored',error: 'order not found' } })
      return { status: 'ignored',orderId: null,note: 'order not found' }
    }
    if (event.kind === 'disputed') result = { ...await deps.disputes.apply(order,event,record),orderId: order.id }
    else {
      if (order.status !== 'paid' || order.dispute_status === 'open') {
        const note = 'order is not eligible for fraud refund'
        await deps.store.commit({ kind: 'event',accountIds: [order.user_id],event: { ...record,status: 'ignored',error: note } })
        return { status: 'ignored',orderId: order.id,note }
      }
      // 全额退款由稳定订单/支付键在支付商端去重；本地先不回收积分，等待真实退款回调。
      let note = '未自动退款，请到后台核对后退款'
      if (site.fraudWarningAutoRefund) {
        note = await deps.requestFraudRefund(order,`fraud_refund:${provider}:${order.provider_payment_id ?? order.id}`)
      }
      await deps.store.commit({ kind: 'event',accountIds: [order.user_id],event: { ...record,error: note } })
      result = { status: 'processed',orderId: order.id,note }
    }
    if (result.status === 'processed') await deps.notifyRisk({ orderId: order.id,
      order, stage: event.kind === 'disputed' ? event.stage : 'fraud_warning',
      key: `${provider}:${event.kind === 'disputed' ? event.disputeId : event.providerPaymentId ?? event.eventId}`,
      credits: result.credits ?? 0, amountCents: event.kind === 'disputed' ? event.amountCents : null,
      reason: event.kind === 'disputed' ? event.reason : null,detail: result.note ?? null })
    return result
  } catch (error) {
    if (isPaymentEventConflict(error)) {
      try {
        const status = await deps.store.seen(provider,event.eventId)
        if (status && status !== 'failed') return { status: 'duplicate',orderId: record.orderId }
      } catch (secondary) { console.error('Risk event conflict lookup failed',secondary) }
    }
    try { await deps.store.recordFailure({ ...record,status: 'failed',error: error instanceof Error ? error.message : String(error) }) }
    catch (secondary) { console.error('Risk event failure recording failed', secondary) }
    throw error
  }
}
