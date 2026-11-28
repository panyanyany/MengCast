import { isPaymentEventConflict } from './platform/database/errors'
import type { OneTimePaymentDependencies } from './order-payment'
import { SubscriptionStateConflictError, type PaymentEventRecord } from './payments/fulfillment-store'
import { site } from '#/config/site'
import { planSubscriptionState } from './order-subscription-state-policy'
import type { FulfillmentResult } from './orders'
import type { PaymentProviderId, SubscriptionEvent } from './payments/types'
import { nowIso } from './util'

/** 状态与积分有效期、事件一起提交；快照竞争只允许同一账户重新规划。 */
export async function processSubscriptionState(
  dependencies: Pick<OneTimePaymentDependencies, 'store' | 'siteDomain' | 'expectedProductId'>,
  provider: PaymentProviderId, event: SubscriptionEvent, payload: string,
): Promise<FulfillmentResult> {
  const { store } = dependencies
  let orderId: string | null = null
  const record = (status: PaymentEventRecord['status'], error: string | null = null, now = nowIso()): PaymentEventRecord => ({ provider, eventId: event.eventId, eventType: event.eventType, orderId, status, error, payload, now })
  try {
    const seen = await store.seen(provider, event.eventId)
    if (seen && seen !== 'failed') return { status: 'duplicate', orderId }
    let sub = await store.findSubscription(provider, event.providerSubscriptionId)
    if (!sub) {
      const note = event.site && event.site !== dependencies.siteDomain ? `subscription of another site: ${event.site}` : 'subscription not found'
      await store.commit({ kind: 'event', accountIds: [], event: record('ignored', note) })
      return { status: 'ignored', orderId, note }
    }
    const owner = sub.user_id
    const products: Record<string, string> = {}
    for (const plan of site.plans) {
      const product = dependencies.expectedProductId(provider, plan.id)
      if (product) products[plan.id] = product
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      orderId = sub.current_order_id
      const now = nowIso()
      const { command, result } = planSubscriptionState(sub, event, now, products)
      try {
        await store.commit({ kind: 'state', accountIds: [owner], state: command, event: record(result.status === 'ignored' ? 'ignored' : 'processed', result.note ?? null, now) })
        return result
      } catch (error) {
        if (!(error instanceof SubscriptionStateConflictError) || error.subscriptionId !== sub.id || attempt === 2) throw error
        const current = await store.findSubscription(provider, event.providerSubscriptionId)
        if (!current || current.user_id !== owner || current.id !== sub.id) throw error
        sub = current
      }
    }
    throw new Error('Subscription state plan exhausted')
  } catch (error) {
    // 只有具体事件键冲突且数据库已有终态，才证明同一事件已完成。
    if (isPaymentEventConflict(error)) {
      try { const status = await store.seen(provider, event.eventId); if (status && status !== 'failed') return { status: 'duplicate', orderId } } catch { /* 诊断失败保留原始异常。 */ }
    }
    try { await store.recordFailure(record('failed', error instanceof Error ? error.message : String(error))) } catch { /* 记录失败不能覆盖业务原错及堆栈。 */ }
    throw error
  }
}
