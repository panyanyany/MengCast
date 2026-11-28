import { createWorkersAdminOrderPaymentDependencies } from './workers-admin-order-payment'
import { createWorkersReconcileDependencies } from './workers-reconcile'
import { createD1AdminOrderQueryStore } from './database/admin-order-query-store'
import type { AdminOrderQueryStore } from '../admin-order-query-store'
import { Hono } from 'hono'

import { createD1AdminAuditStore } from './database/admin-audit-store'

import { createD1RefundStore } from './database/d1-refund-store'

import { getWorkersOrderProvider as getOrderProvider } from './workers-payment-providers'

import type { AppContext } from '../types'

import * as shared from '../admin-routes/orders'
import type { AdminOrderActionDependencies, AdminOrderRefundDependencies } from '../admin-routes/orders'

/** Workers默认能力仅在请求到达共用工厂并通过权限后创建。 */
export function createAdminOrderQueryRoutes(store?: AdminOrderQueryStore) {
  return shared.createAdminOrderQueryRoutes<AppContext>(store ?? (c => { const env = c.env; return (createD1AdminOrderQueryStore(env.DB)) }))
}

/** Workers默认能力仅在请求到达共用工厂并通过权限后创建。 */
export function createAdminOrderActionRoutes(dependencies?: AdminOrderActionDependencies) {
  return shared.createAdminOrderActionRoutes<AppContext>(dependencies ?? (c => { const env = c.env; return ({ orders: createD1AdminOrderQueryStore(env.DB), reconcile: createWorkersReconcileDependencies(env), audit: createD1AdminAuditStore(env.DB), markPaid: createWorkersAdminOrderPaymentDependencies(env) }) }))
}

/** Workers默认能力仅在请求到达共用工厂并通过权限后创建。 */
export function createAdminOrderRefundRoutes(dependencies?: AdminOrderRefundDependencies) {
  return shared.createAdminOrderRefundRoutes<AppContext>(dependencies ?? (c => { const env = c.env; return ({ orders: createD1AdminOrderQueryStore(env.DB), audit: createD1AdminAuditStore(env.DB), refunds: createD1RefundStore(env.DB), providerFor: (id: string) => getOrderProvider(env, id) }) }))
}

export const adminOrderRoutes = new Hono<AppContext>().route('/', createAdminOrderQueryRoutes()).route('/', createAdminOrderActionRoutes()).route('/', createAdminOrderRefundRoutes())
