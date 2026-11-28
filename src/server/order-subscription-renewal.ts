import type { OneTimePaymentDependencies } from './order-payment'
import { planSubscriptionRenewal } from './order-subscription-renewal-policy'
import { SubscriptionRenewalConflictError, type PaymentEventRecord } from './payments/fulfillment-store'
import { isLedgerIdempotencyConflict, isPaymentEventConflict } from './platform/database/errors'
import { nowIso } from './util'
import type { FulfillmentResult } from './orders'
import type { PaidEvent, PaymentProviderId, SubscriptionCharge } from './payments/types'
import type { SubscriptionRow } from './domain/rows'

/** 续费订单主键单独判断，不能与支付事件的完整唯一键混用。 */
function isOrderConflict(error: unknown) {
  if (!error || typeof error !== 'object') return false
  const e = error as { code?: unknown; table?: unknown; constraint?: unknown; message?: unknown }
  if (e.code === '23505') return e.table === 'orders' && e.constraint === 'orders_pkey'
  const message = typeof e.message === 'string' ? e.message.replace(/^D1_ERROR: /, '').replace(/: SQLITE_CONSTRAINT(?: \(extended: SQLITE_CONSTRAINT_(?:UNIQUE|PRIMARYKEY)\))?$/, '') : ''
  return message === 'UNIQUE constraint failed: orders.id'
}

/** 公共续费每次重读完整快照再核价；适配层原子写入事件、订单、积分与订阅。 */
export async function processSubscriptionRenewal(
  dependencies: OneTimePaymentDependencies, provider: PaymentProviderId, event: PaidEvent,
  charge: SubscriptionCharge, initial: SubscriptionRow, payload: string,
): Promise<FulfillmentResult> {
  const { store } = dependencies
  let sub = initial, orderId = sub.current_order_id
  const record = (status: PaymentEventRecord['status'], error: string | null = null, now = nowIso()): PaymentEventRecord => ({ provider, eventId: event.eventId, eventType: event.eventType, orderId, status, error, payload, now })
  /** 完整历史流水与原始批次证明成功，退款或套餐变化不影响历史判重。 */
  const completed = async () => {
    const paid = event.providerPaymentId ? await store.findPaidOrder(provider, event.providerPaymentId) : null
    if (!paid) return false
    if (paid.user_id !== sub.user_id || !await store.hasSubscriptionPurchase(paid, charge.providerSubscriptionId)) throw new Error('Subscription renewal purchase proof mismatch')
    orderId = paid.id
    await store.commit({ kind: 'event', accountIds: [], event: record('processed') })
    return true
  }
  let result: FulfillmentResult | undefined
  try {
    const seen = await store.seen(provider, event.eventId)
    if (seen && seen !== 'failed') return { status: 'duplicate', orderId: null }
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await completed()) return { status: 'duplicate', orderId }
      if (!event.providerPaymentId) {
        const note = 'subscription charge without payment id'
        await store.commit({ kind: 'event', accountIds: [], event: record('mismatch', note) })
        return { status: 'mismatch', orderId, note }
      }
      const now = nowIso()
      const { mismatch, command } = await planSubscriptionRenewal(provider, event, charge, sub, now, dependencies.expectedProductId(provider, sub.plan_id))
      orderId = command.order.id
      try {
        await store.commit({ kind: 'renewal', accountIds: [sub.user_id], renewal: command, event: record(mismatch ? 'mismatch' : 'processed', mismatch, now) })
        result = { status: mismatch ? 'mismatch' : 'processed', orderId, ...(mismatch ? { note: mismatch } : {}) }
        break
      } catch (error) {
        if (!(error instanceof SubscriptionRenewalConflictError) || attempt === 2) throw error
        const current = await store.findSubscription(provider, charge.providerSubscriptionId)
        if (!current || current.user_id !== initial.user_id) throw error
        sub = current
      }
    }
  } catch (error) {
    if (isPaymentEventConflict(error)) {
      try { const status = await store.seen(provider, event.eventId); if (status && status !== 'failed') return { status: 'duplicate', orderId } } catch { /* 诊断失败保留原错。 */ }
    }
    if (error instanceof SubscriptionRenewalConflictError || isLedgerIdempotencyConflict(error) || isOrderConflict(error)) {
      try { if (await completed()) return { status: 'duplicate', orderId } } catch { /* 诊断失败保留原业务异常及堆栈。 */ }
    }
    try { await store.recordFailure(record('failed', error instanceof Error ? error.message : String(error))) } catch { /* 失败记录不能覆盖原错。 */ }
    throw error
  }
  if (!result) throw new Error('Subscription renewal plan exhausted')
  // 通知在事务之后；通知失败不能把成功事件改写为 failed。
  if (result.status === 'processed' && result.orderId) await dependencies.notifyPaid(result.orderId)
  return result
}
