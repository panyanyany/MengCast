import type { ReconcileStatus } from '#/shared/contracts'
// 主动对账：webhook 丢失或延迟时，向支付商查单补救。查到的付款走与 webhook 相同的 processPaymentEvent
// （同样的入账前核对和幂等键），所以和迟到的 webhook 撞在一起也只会入账一次。
// 触发点：成功页轮询久等未到账时（POST /api/orders/:id/reconcile）、Cron 扫 pending 订单、后台订单详情手动查单
import { processPaymentEvent, type PaymentEventDependencies } from './orders'
import type { ReconcileStore, ReconcileCandidateStore } from './reconcile-store'
import type { PaymentProvider } from './payments/types'
import type { OrderRow } from './domain/rows'

export type { ReconcileStatus } from '#/shared/contracts'

/** 只注入认领、支付商定位和统一入账能力，外部查单不占数据库事务。 */
export interface ReconcileDependencies {
  store: ReconcileStore
  providerFor(id: string): PaymentProvider | null
  payment: PaymentEventDependencies
}

export async function reconcileOrder(
  deps: ReconcileDependencies,
  order: OrderRow,
  options: { minIntervalMs?: number; now?: number } = {},
): Promise<ReconcileStatus> {
  if (order.status === 'paid' || order.status === 'refunded') return 'skipped'
  if (!deps.providerFor(order.provider)?.fetchPaidEvent) return 'skipped'
  // 认领同时核验终态、人工复核和节流；后续只使用数据库返回的最新订单。
  const now = options.now ?? Date.now()
  const claimed = await deps.store.claim({ orderId: order.id, now: new Date(now).toISOString(),
    cutoff: new Date(now - (options.minIntervalMs ?? 0)).toISOString() })
  if (claimed.status !== 'claimed') return claimed.status
  const current = claimed.order
  const provider = deps.providerFor(current.provider)
  if (!provider?.fetchPaidEvent) return 'skipped'
  const lookup = await provider.fetchPaidEvent({ id: current.id, packageId: current.package_id,
    providerSessionId: current.provider_session_id })
  if (!lookup) return 'unpaid'
  const result = await processPaymentEvent(deps.payment, provider.id, lookup.event, JSON.stringify(lookup.raw))
  return result.status
}

/** 两种平台显式传入同一组候选、认领及支付能力。 */
export interface ReconcileSweepDependencies extends Omit<ReconcileDependencies, 'store'> {
  store: ReconcileStore & ReconcileCandidateStore
}

// Cron：创建 10 分钟到 24 小时之间、仍是 pending 的订单逐个查单。指数退避：订单年龄比上次查单时翻倍才再查，
// 一单最多查约 8 次（10、20、40 分钟……约 21 小时）。userId 只给本地 e2e 用，把扫描范围限定到测试用户
export async function reconcilePendingOrders(deps: ReconcileSweepDependencies, options: { now?: number; userId?: string } = {}) {
  const now = options.now ?? Date.now()
  const rows = await deps.store.scanDue({ now: new Date(now).toISOString(), userId: options.userId })

  const counts: Partial<Record<ReconcileStatus | 'error', number>> = {}
  for (const order of rows) {
    let status: ReconcileStatus | 'error'
    try {
      status = await reconcileOrder(deps, order, { now })
    } catch (error) {
      // 单个订单查单失败（支付商超时等）不影响其他订单，下一轮按退避继续
      console.error('order reconcile failed', order.id, error)
      status = 'error'
    }
    counts[status] = (counts[status] ?? 0) + 1
  }
  return { checked: rows.length, ...counts }
}
