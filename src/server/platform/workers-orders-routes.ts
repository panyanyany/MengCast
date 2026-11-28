import { createWorkersReconcileDependencies } from './workers-reconcile'

import { rateLimit } from './workers-http'
import { createD1BillingQueryStore } from './database/billing-query-store'
import { reconcileOrder } from '../reconcile'
import type { AppContext } from '../types'

import { createOrderRoutes as createSharedRoutes, type OrderRouteDependencies } from '../routes/orders'

function defaultDependencies(env: Env): OrderRouteDependencies {
  return {
    billing: createD1BillingQueryStore(env.DB),
    reconcile: (order, options) => reconcileOrder(createWorkersReconcileDependencies(env), order, options),
    limit: key => rateLimit(env.AUTH_LIMITER, key),
  }
}

/** Workers默认入口逐请求装配；完整显式能力也复用同一公共工厂。 */
export function createOrderRoutes(provided?: OrderRouteDependencies) {
  return createSharedRoutes<AppContext>(provided ?? (c => defaultDependencies(c.env)))
}

export const orderRoutes = createOrderRoutes()
