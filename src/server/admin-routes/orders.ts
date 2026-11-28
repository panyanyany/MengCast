import type { HttpAppContext } from '../http-context'
import { resolveHttpDependencies, type HttpDependencies } from '../http-dependencies'

import type { AdminOrderQueryStore } from '../admin-order-query-store'
import { Hono } from 'hono'
import { assertMarkPaidOrder } from '../admin-credit-store'

import type { AdminAuditStore } from '../admin-audit-store'
import { markOrderPaid, type AdminOrderPaymentDependencies } from '../admin-order-payment'
import { assertProviderRefundAllowed, localRefundKey } from '../orders'

import type { RefundStore } from '../payments/refund-store'
import type { PaymentProvider } from '../payments/types'

import { pageParams, readJson, requireAdmin } from '../http'
import { reconcileOrder, type ReconcileDependencies } from '../reconcile'

import { ApiError, createId, nowIso } from '../util'

/** 只读工厂独立注入原生查询；每个GET在使用能力之前检查管理员。 */
export function createAdminOrderQueryRoutes<E extends HttpAppContext = HttpAppContext>(store: HttpDependencies<AdminOrderQueryStore, E>) {
  const routes = new Hono<E>()
  routes.get('/orders', async (c) => {
    requireAdmin(c)
    const { limit, offset } = pageParams(c)
    const orders = await (resolveHttpDependencies(store, c)).listOrders({
      status: c.req.query('status'), provider: c.req.query('provider'), q: c.req.query('q'), limit, offset,
    })
    return c.json({ orders })
  })
  routes.get('/orders/:id', async (c) => {
    requireAdmin(c)
    const detail = await (resolveHttpDependencies(store, c)).findOrderDetail(c.req.param('id'))
    if (!detail) throw new ApiError(404, 'not_found')
    return c.json(detail)
  })
  return routes
}

/** 完整查单和补单动作依赖，退款仍由独立后继工厂迁移。 */
export interface AdminOrderActionDependencies {
  orders: Pick<AdminOrderQueryStore, 'findOrder'>
  markPaid: AdminOrderPaymentDependencies
  reconcile: ReconcileDependencies
  audit: AdminAuditStore
}

/** 查单审计为独立动作记录；补单复用原事务审计，通知仍在提交之后。 */
export function createAdminOrderActionRoutes<E extends HttpAppContext = HttpAppContext>(dependencies: HttpDependencies<AdminOrderActionDependencies, E>) {
  const routes = new Hono<E>()
  routes.post('/orders/:id/reconcile', async (c) => {
    const admin = requireAdmin(c)
    const order = await (resolveHttpDependencies(dependencies, c).orders).findOrder(c.req.param('id'))
    if (!order) throw new ApiError(404, 'not_found')
    const status = await reconcileOrder(resolveHttpDependencies(dependencies, c).reconcile, order)
    await (resolveHttpDependencies(dependencies, c).audit).append({ auditId: createId('aud'), adminUserId: admin.id,
      action: 'order.reconcile', targetType: 'order', targetId: order.id, detail: { status }, now: nowIso() })
    return c.json({ status })
  })
  routes.post('/orders/:id/mark-paid', async (c) => {
    const admin = requireAdmin(c)
    const order = await (resolveHttpDependencies(dependencies, c).orders).findOrder(c.req.param('id'))
    // 保留资格先于请求体校验；最终原生事务重读，预检不授权陈旧写入。
    assertMarkPaidOrder(order)
    const { note } = await readJson<{ note: string }>(c)
    await markOrderPaid(resolveHttpDependencies(dependencies, c).markPaid, admin.id, order.id, note)
    return c.json({ ok: true })
  })
  return routes
}

/** 退款能力整组注入；外部付款商调用与本地账务事务分别保留各自提交边界。 */
export interface AdminOrderRefundDependencies {
  orders: Pick<AdminOrderQueryStore, 'findOrder'>
  refunds: RefundStore
  audit: AdminAuditStore
  providerFor(id: string): PaymentProvider | null
}

/** 本地退款将审计交给原生事务；付款商成功后的独立审计不承诺外部回滚。 */
export function createAdminOrderRefundRoutes<E extends HttpAppContext = HttpAppContext>(dependencies: HttpDependencies<AdminOrderRefundDependencies, E>) {
  const routes = new Hono<E>()
  routes.post('/orders/:id/refund', async (c) => {
    const admin = requireAdmin(c)
    const order = await (resolveHttpDependencies(dependencies, c).orders).findOrder(c.req.param('id'))
    if (!order) throw new ApiError(404, 'not_found')
    if (order.status !== 'paid') throw new ApiError(409, 'order_not_paid')
    const body = await readJson<{ note?: string; amountCents?: number | null; mode?: 'provider' | 'local'; refundId?: string }>(c)
    const note = body.note?.trim() ?? ''
    if (!note) throw new ApiError(400, 'note_required')
    const remaining = Math.max(0, (order.paid_amount_cents ?? order.amount_cents) - order.refunded_amount_cents)
    const amountCents = body.amountCents ?? remaining
    if (!Number.isInteger(amountCents) || amountCents <= 0 || amountCents > remaining) throw new ApiError(400, 'invalid_amount')
    const fullAmount = amountCents === remaining

    const provider = body.mode === 'local' ? null : resolveHttpDependencies(dependencies, c).providerFor(order.provider)
    if (provider?.refund) {
      if (!order.provider_payment_id) throw new ApiError(409, 'missing_provider_payment')
      assertProviderRefundAllowed(order)
      const result = await provider.refund({
        orderId: order.id,
        packageId: order.package_id,
        providerPaymentId: order.provider_payment_id,
        amountCents,
        fullAmount,
        currency: order.paid_currency ?? order.currency,
        reason: note,
      })
      await (resolveHttpDependencies(dependencies, c).audit).append({ auditId: createId('aud'), adminUserId: admin.id,
        action: 'order.refund_requested', targetType: 'order', targetId: order.id, detail: { note, amountCents, ...result }, now: nowIso() })
      return c.json({ ok: true, requested: true, refunded: false, ...result })
    }

    const refundId = body.refundId?.trim()
    const result = await (resolveHttpDependencies(dependencies, c).refunds).refund({
      orderId: order.id, now: nowIso(),
      refund: { refundKey: localRefundKey(order, refundId, amountCents), amountCents: fullAmount ? null : amountCents, note: `admin: ${note}` },
      adminAudit: { auditId: createId('aud'), adminUserId: admin.id, detail: { note, amountCents, refundId } },
    })
    return c.json({ ok: true, requested: false, refunded: result.status === 'processed' })
  })
  return routes
}

// 默认Workers逐请求装配完整D1能力。
