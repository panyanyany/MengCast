import type { HttpAppContext } from '../http-context'
import { resolveHttpDependencies, type HttpDependencies } from '../http-dependencies'

import { Hono } from 'hono'
import type { BillingQueryStore } from '../billing-query-store'
import { pageParams, publicOrder, requireUser } from '../http'

import { type ReconcileStatus } from '../reconcile'
import type { OrderRow } from '../domain/rows'
import { ApiError } from '../util'

/** 只接受具体账单、主动查单及限流能力；支付状态不来自浏览器。 */
export interface OrderRouteDependencies {
  billing: BillingQueryStore
  reconcile(order: OrderRow, options: { minIntervalMs: number }): Promise<ReconcileStatus>
  limit(key: string): Promise<void>
}

/** 默认Workers装配保留现有Env入口，不在业务中判断数据库平台。 */

/** 宿主负责会话与CSRF，所有订单读取均限定可信会话用户。 */
export function createOrderRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<OrderRouteDependencies, E>) {
  const routes = new Hono<E>()
  routes.get('/api/orders', async (c) => {
    const user = requireUser(c)
    const { limit, offset } = pageParams(c)
    const deps = resolveHttpDependencies(provided, c)
    const rows = await deps.billing.listOrders(user.id, limit, offset)
    return c.json({ orders: rows.map(publicOrder) })
  })
  routes.get('/api/orders/:id', async (c) => {
    const user = requireUser(c)
    const deps = resolveHttpDependencies(provided, c)
    const order = await deps.billing.findOrder(c.req.param('id'), user.id)
    if (!order) throw new ApiError(404, 'not_found')
    return c.json({ order: publicOrder(order), credits: user.credits })
  })
  routes.post('/api/orders/:id/reconcile', async (c) => {
    const user = requireUser(c)
    const deps = resolveHttpDependencies(provided, c)
    await deps.limit(`reconcile:${user.id}`)
    const id = c.req.param('id')
    const order = await deps.billing.findOrder(id, user.id)
    if (!order) throw new ApiError(404, 'not_found')
    const status = await deps.reconcile(order, { minIntervalMs: 10_000 })
    // 外部查单期间订单可能消失或换归属，返回前必须再次按本人定位。
    const latest = await deps.billing.findOrder(id, user.id)
    if (!latest) throw new ApiError(404, 'not_found')
    return c.json({ reconcile: status, order: publicOrder(latest), credits: await deps.billing.balance(user.id) })
  })
  return routes
}

// 既有Workers应用继续使用同名导出挂载。
