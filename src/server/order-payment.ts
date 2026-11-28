import { findPlan } from '#/config/site'
import { checkPaidEvent } from './order-payment-helpers'
import { isLedgerIdempotencyConflict, isPaymentEventConflict } from './platform/database/errors'
import { nowIso } from './util'
import type { PaidEvent, PaymentProviderId } from './payments/types'
import { PaymentOrderConflictError } from './payments/fulfillment-store'
import type { OrderRow } from './domain/rows'
import type { PaymentEventRecord, PaymentFulfillmentStore, PaymentNotifications } from './payments/fulfillment-store'
import type { FulfillmentResult } from './orders'

export interface OneTimePaymentDependencies extends PaymentNotifications {
  store: PaymentFulfillmentStore
  siteDomain: string
  expectedProductId(provider: PaymentProviderId, packageId: string): string | null
  referralCredits(): Promise<number>
}

/** 公共一次性付款规则；事件、账务、邀请奖励与订单由适配器原子提交。 */
export async function processOneTimePayment(dependencies: OneTimePaymentDependencies, provider: PaymentProviderId, event: PaidEvent, payload: string): Promise<FulfillmentResult> {
  const { store } = dependencies
  const seen = await store.seen(provider, event.eventId)
  if (seen && seen !== 'failed') return { status: 'duplicate', orderId: null }
  let expected: Pick<OrderRow, 'id' | 'user_id' | 'provider' | 'package_id' | 'credits' | 'amount_cents' | 'currency'> | undefined
  let orderId: string | null = null
  const record = (status: PaymentEventRecord['status'], error: string | null = null): PaymentEventRecord => ({ provider, eventId: event.eventId, eventType: event.eventType, orderId, status, error, payload, now: nowIso() })
  let result: FulfillmentResult
  try {
    const order = await store.findOrder(provider, event)
    orderId = order?.id ?? null
    if (!order) {
      result = event.site && event.site !== dependencies.siteDomain
        ? { status: 'ignored', orderId, note: `order of another site: ${event.site}` }
        : { status: 'orphan', orderId, note: 'order not found' }
      await store.commit({ kind: 'event', accountIds: [], event: record(result.status === 'ignored' ? 'ignored' : 'orphan', result.note) })
    } else if (order.status === 'paid' || order.status === 'refunded') {
      result = { status: 'duplicate', orderId }
      await store.commit({ kind: 'event', accountIds: [order.user_id], event: record('processed') })
    } else {
      // 订阅套餐必须带扣款信息；否则不能把有有效期的积分当永久积分出售。
      const mismatch = findPlan(order.package_id) ? `plan ${order.package_id} paid without subscription`
        : checkPaidEvent(order, event, dependencies.expectedProductId(provider, order.package_id))
      expected = { id: order.id, user_id: order.user_id, provider: order.provider, package_id: order.package_id, credits: order.credits, amount_cents: order.amount_cents, currency: order.currency }
      const now = nowIso()
      const write = { expected, id: order.id, event, now }
      await store.commit(mismatch
        ? { kind: 'mismatch', accountIds: [order.user_id], event: record('mismatch', mismatch), order: { ...write, mode: 'mismatch' } }
        : { kind: 'payment', accountIds: [order.user_id], event: record('processed'), order: { ...write, mode: 'paid' },
          referralCredits: await dependencies.referralCredits(), ledger: {
            userId: order.user_id, delta: order.credits, reason: 'purchase', refId: order.id, idempotencyKey: `order:${order.id}`,
          } })
      result = { status: mismatch ? 'mismatch' : 'processed', orderId, ...(mismatch ? { note: mismatch } : {}) }
    }
  } catch (error) {
    if (error instanceof PaymentOrderConflictError && expected && error.orderId === expected.id) {
      let current: OrderRow | null = null
      try { current = await store.findOrder(provider, event) } catch { /* 诊断失败保留原规划冲突及堆栈。 */ }
      // 仅同一业务身份的明确终态可记为重复；换账户或核价输入变化必须暴露。
      if (current && (current.status === 'paid' || current.status === 'refunded')
        && Object.keys(expected).every((key) => current![key as keyof OrderRow] === expected![key as keyof typeof expected])) {
        try { await store.commit({ kind: 'event', accountIds: [], event: record('processed') }) } catch (duplicateError) {
          if (!isPaymentEventConflict(duplicateError)) throw duplicateError
          let completed: string | null = null
          try { completed = await store.seen(provider, event.eventId) } catch { /* 保留原事件唯一冲突。 */ }
          if (!completed || completed === 'failed') throw duplicateError
        }
        return { status: 'duplicate', orderId }
      }
    }
    if (isPaymentEventConflict(error)) {
      let completed: string | null = null
      try { completed = await store.seen(provider, event.eventId) } catch { /* 诊断读取失败时保留原约束错误。 */ }
      if (completed && completed !== 'failed') return { status: 'duplicate', orderId }
    }
    if (isLedgerIdempotencyConflict(error)) {
      let completed: Awaited<ReturnType<typeof store.findOrder>> = null
      try { completed = await store.findOrder(provider, event) } catch { /* 诊断读取失败时保留原约束错误。 */ }
      let purchased = false
      try { purchased = !!completed && await store.hasPurchase(completed) } catch { /* 历史流水探测故障不能覆盖原约束错误。 */ }
      if (completed && purchased) {
        orderId = completed.id
        try { await store.commit({ kind: 'event', accountIds: [], event: record('processed') }) } catch (duplicateError) {
          if (!isPaymentEventConflict(duplicateError)) throw duplicateError
          let status: string | null = null
          try { status = await store.seen(provider, event.eventId) } catch { /* 保留当前事件写入的原始冲突。 */ }
          if (!status || status === 'failed') throw duplicateError
        }
        return { status: 'duplicate', orderId }
      }
    }
    try { await store.recordFailure(record('failed', error instanceof Error ? error.message : String(error))) } catch (recordError) {
      // 记录故障不能覆盖导致付款失败的原始异常和堆栈。
      console.error('Payment failure record failed', { provider, eventId: event.eventId, orderId }, recordError)
    }
    throw error
  }
  // 提交后才通知；通知故障不能把已入账事件重新标记为失败。
  if (result.status === 'processed' && result.orderId) await dependencies.notifyPaid(result.orderId)
  return result
}
