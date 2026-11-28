import { Hono } from 'hono'
import { createAdminUserQueryRoutes, createAdminUserMutationRoutes } from './workers-admin-users-routes'
import { createAdminOrderQueryRoutes, createAdminOrderActionRoutes, createAdminOrderRefundRoutes } from './workers-admin-orders-routes'
import { createAdminOperationsRoutes } from './workers-admin-operations-routes'
import { createAdminStatsRoutes } from './workers-admin-stats-routes'
import { createAdminGenerationQueryRoutes, createAdminGenerationActionRoutes } from './workers-admin-generations-routes'
import { createAdminTakedownQueryRoutes, createAdminTakedownActionRoutes } from './workers-admin-takedowns-routes'
import { createAdminEmailRoutes } from './workers-admin-emails-routes'
import { requireAdmin } from '../http'

import { registerWorkersProbeAdminRoutes } from './workers-probes'
import { createAdminRedeemRoutes } from './workers-redeem'
import { createAdminReferralRoutes } from './workers-referrals'
import { createAdminReportRoutes } from './workers-reports'
import { registerSettingsAdminRoutes } from './workers-settings'

import type { AppContext } from '../types'
import { createAdminRoutes as shared, type AdminRouteDependencies } from '../admin'

/** Workers默认组合与公共工厂挂载相同业务；显式能力不读取默认绑定。 */
export function createAdminRoutes(provided?: AdminRouteDependencies) {
  if (provided) return shared<AppContext>(provided)
  const routes = new Hono<AppContext>()
  routes.use('*', async (c, next) => {
    requireAdmin(c)
    await next()
  })
  routes.route('/', createAdminUserQueryRoutes())
  routes.route('/', createAdminUserMutationRoutes())
  routes.route('/', createAdminOrderQueryRoutes())
  routes.route('/', createAdminOrderActionRoutes())
  routes.route('/', createAdminOrderRefundRoutes())
  routes.route('/', createAdminReportRoutes())
  routes.route('/', createAdminRedeemRoutes())
  routes.route('/', createAdminReferralRoutes())
  registerSettingsAdminRoutes(routes)
  registerWorkersProbeAdminRoutes(routes)
  routes.route('/', createAdminStatsRoutes())
  routes.route('/', createAdminGenerationQueryRoutes())
  routes.route('/', createAdminGenerationActionRoutes())
  routes.route('/', createAdminTakedownQueryRoutes())
  routes.route('/', createAdminTakedownActionRoutes())
  routes.route('/', createAdminOperationsRoutes())
  routes.route('/', createAdminEmailRoutes())
  return routes
}

export const adminRoutes = createAdminRoutes()
