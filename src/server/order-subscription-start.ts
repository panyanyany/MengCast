import { SubscriptionActivationConflictError, type PaymentEventRecord } from './payments/fulfillment-store'
import { isLedgerIdempotencyConflict } from './platform/database/errors'
import type { OneTimePaymentDependencies } from './order-payment'
import type { SubscriptionRow } from './domain/rows'
import { findPlan } from '#/config/site'
import { checkPaidEvent } from './order-payment-helpers'
import type { FulfillmentResult } from './orders'
import type { PaidEvent, PaymentProviderId, SubscriptionCharge } from './payments/types'
import { addInterval, grantWindow, nextGrantAt } from './domain/subscription-calendar'
import { createId, nowIso } from './util'

export interface SubscriptionStartDependencies extends OneTimePaymentDependencies {
  /** 已存在订阅交回统一分流；回调负责续费事件记录与成功通知。 */
  renew(event: PaidEvent, charge: SubscriptionCharge, subscription: SubscriptionRow): Promise<FulfillmentResult>
}

/** 仅识别完整事件键或远端订阅键，未知唯一约束保留原错。 */
function startConflict(error: unknown, kind: 'event' | 'subscription') {
  if (!error || typeof error !== 'object') return false
  const e = error as { code?: unknown; table?: unknown; constraint?: unknown; message?: unknown }
  const table = kind === 'event' ? 'payment_events' : 'subscriptions'
  const column = kind === 'event' ? 'event_id' : 'provider_subscription_id'
  if (e.code === '23505') return e.table === table && e.constraint === `${table}_provider_${column}_key`
  const message = typeof e.message === 'string' ? e.message.replace(/^D1_ERROR: /, '').replace(/: SQLITE_CONSTRAINT(?: \(extended: SQLITE_CONSTRAINT_UNIQUE\))?$/, '') : ''
  return message === `UNIQUE constraint failed: ${table}.provider, ${table}.${column}`
}

/** 公共首付政策；原生适配器在同一事务提交事件、订阅、积分、订单与邀请奖励。 */
export async function processSubscriptionStart(
  dependencies: SubscriptionStartDependencies, provider: PaymentProviderId, event: PaidEvent, charge: SubscriptionCharge, payload: string,
): Promise<FulfillmentResult> {
  const { store } = dependencies
  const seen = await store.seen(provider, event.eventId)
  if (seen && seen !== 'failed') return { status: 'duplicate', orderId: null }
  let orderId: string | null = null
  const record = (status: PaymentEventRecord['status'], error: string | null = null): PaymentEventRecord => ({ provider, eventId: event.eventId, eventType: event.eventType, orderId, status, error, payload, now: nowIso() })
  let result: FulfillmentResult
  try {
    const order = await store.findOrder(provider, event)
    orderId = order?.id ?? null
    const paid = event.providerPaymentId ? await store.findPaidOrder(provider, event.providerPaymentId) : null
    const sub = await store.findSubscription(provider, charge.providerSubscriptionId)
    if (sub && order && sub.user_id !== order.user_id) throw new Error('Subscription buyer mismatch')
    if (paid) {
      if (!await store.hasSubscriptionPurchase(paid, sub ? charge.providerSubscriptionId : undefined)) throw new Error('Subscription purchase proof mismatch')
      orderId = paid?.id ?? orderId
      result = { status: 'duplicate', orderId }
      await store.commit({ kind: 'event', accountIds: [], event: record('processed') })
    } else if (sub) {
      return await dependencies.renew(event, charge, sub)
    } else if (order?.status === 'paid' || order?.status === 'refunded') {
      result = { status: 'duplicate', orderId }
      await store.commit({ kind: 'event', accountIds: [], event: record('processed') })
    } else if (!order) {
      result = event.site && event.site !== dependencies.siteDomain
        ? { status: 'ignored', orderId, note: `order of another site: ${event.site}` }
        : { status: 'orphan', orderId, note: 'subscription order not found' }
      await store.commit({ kind: 'event', accountIds: [], event: record(result.status === 'ignored' ? 'ignored' : 'orphan', result.note) })
    } else {
      const plan = findPlan(order.package_id)
      const mismatch = plan ? checkPaidEvent(order, event, dependencies.expectedProductId(provider, order.package_id)) : `package ${order.package_id} is not a subscription plan`
      const now = nowIso()
      if (mismatch || !plan) {
        await store.commit({ kind: 'mismatch', accountIds: [order.user_id], order: { id: order.id, mode: 'mismatch', event, now }, event: record('mismatch', mismatch) })
        return { status: 'mismatch', orderId, note: mismatch ?? undefined }
      }
      const start = charge.periodStart ?? now
      const period = { interval: plan.interval, current_period_start: start, current_period_end: charge.periodEnd ?? addInterval(start, plan.interval) }
      const subscription: SubscriptionRow = { id: createId('sub'), user_id: order.user_id, provider, provider_subscription_id: charge.providerSubscriptionId,
        provider_customer_id: charge.providerCustomerId ?? null, plan_id: plan.id, credits_per_month: order.credits,
        amount_cents: order.amount_cents, currency: order.currency, status: 'active', cancel_at_period_end: 0, ...period,
        current_order_id: order.id, grants_done: 1, next_grant_at: nextGrantAt(period, 1), state_at: null, created_at: now, updated_at: now, ended_at: null }
      await store.commit({ kind: 'activation', accountIds: [order.user_id], activation: { subscription, order }, referralCredits: await dependencies.referralCredits(),
        ledger: { userId: order.user_id, delta: order.credits, reason: 'subscription', refId: order.id, idempotencyKey: `order:${order.id}`, expiresAt: grantWindow(period, 0).expiresAt },
        order: { id: order.id, mode: 'paid', event, now }, event: record('processed') })
      result = { status: 'processed', orderId }
    }
  } catch (error) {
    if (startConflict(error, 'event')) {
      try { const status = await store.seen(provider, event.eventId); if (status && status !== 'failed') return { status: 'duplicate', orderId } } catch { /* 诊断故障保留原错。 */ }
    }
    if (isLedgerIdempotencyConflict(error) || error instanceof SubscriptionActivationConflictError || startConflict(error, 'subscription')) {
      let completed = null
      try {
        const order = await store.findOrder(provider, event)
        if (order && await store.hasSubscriptionPurchase(order)) completed = order
      } catch { /* 完整入账身份读取失败不能覆盖原约束错误。 */ }
      if (completed) {
        orderId = completed.id
        try { await store.commit({ kind: 'event', accountIds: [], event: record('processed') }) } catch (conflict) {
          if (!startConflict(conflict, 'event')) throw conflict
          let status: string | null = null
          try { status = await store.seen(provider, event.eventId) } catch { /* 保留当前事件冲突。 */ }
          if (!status || status === 'failed') throw conflict
        }
        return { status: 'duplicate', orderId }
      }
      if (startConflict(error, 'subscription')) {
        let existing: SubscriptionRow | null = null
        try { existing = await store.findSubscription(provider, charge.providerSubscriptionId) } catch { /* 保留激活失败原错。 */ }
        if (existing && orderId) {
          let order = null
          try { order = await store.findOrder(provider, event) } catch { /* 保留原约束错误。 */ }
          if (order && existing.user_id === order.user_id && existing.current_order_id !== order.id) return dependencies.renew(event, charge, existing)
        }
      }
    }
    try { await store.recordFailure(record('failed', error instanceof Error ? error.message : String(error))) } catch { /* 失败日志不能覆盖原错及堆栈。 */ }
    throw error
  }
  // 提交后才通知；通知失败不能把已入账事件改为失败。
  if (result.status === 'processed' && result.orderId) await dependencies.notifyPaid(result.orderId)
  return result
}
