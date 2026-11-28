import type { HttpAppContext } from './http-context'

import { Hono } from 'hono'
import { createAdminUserQueryRoutes, createAdminUserMutationRoutes } from './admin-routes/users'
import { createAdminOrderQueryRoutes, createAdminOrderActionRoutes, createAdminOrderRefundRoutes } from './admin-routes/orders'
import { createAdminOperationsRoutes } from './admin-routes/operations'
import { createAdminStatsRoutes } from './admin-routes/stats'
import { createAdminGenerationQueryRoutes, createAdminGenerationActionRoutes } from './admin-routes/generations'
import { createAdminTakedownQueryRoutes, createAdminTakedownActionRoutes } from './admin-routes/takedowns'
import { createAdminEmailRoutes } from './admin-routes/emails'
import { requireAdmin } from './http'
import { createProbeAdminRoutes } from './probes'

import { createAdminRedeemRoutes } from './redeem'
import { createAdminReferralRoutes } from './referrals'
import { createAdminReportRoutes } from './reports'

import { createSettingsAdminRoutes, type SettingsAdminDependencies } from './settings-admin-routes'

/** 聚合依赖只接具体能力，平台resolver由默认宿主组合拥有。 */
type RouteCapabilities<T> = Exclude<NonNullable<T>, (...arguments_: never[]) => unknown>

/** 完整后台依赖整组注入；直接复用具体子路由契约，避免聚合层再造业务接口。 */
export interface AdminRouteDependencies {
  users: {
    query: RouteCapabilities<Parameters<typeof createAdminUserQueryRoutes>[0]>
    mutation: RouteCapabilities<Parameters<typeof createAdminUserMutationRoutes>[0]>
  }
  orders: {
    query: RouteCapabilities<Parameters<typeof createAdminOrderQueryRoutes>[0]>
    actions: RouteCapabilities<Parameters<typeof createAdminOrderActionRoutes>[0]>
    refunds: RouteCapabilities<Parameters<typeof createAdminOrderRefundRoutes>[0]>
  }
  reports: RouteCapabilities<Parameters<typeof createAdminReportRoutes>[0]>
  redeem: RouteCapabilities<Parameters<typeof createAdminRedeemRoutes>[0]>
  referrals: RouteCapabilities<Parameters<typeof createAdminReferralRoutes>[0]>
  settings: SettingsAdminDependencies
  probes: Parameters<typeof createProbeAdminRoutes>[0]
  stats: RouteCapabilities<Parameters<typeof createAdminStatsRoutes>[0]>
  generations: {
    query: RouteCapabilities<Parameters<typeof createAdminGenerationQueryRoutes>[0]>
    actions: RouteCapabilities<Parameters<typeof createAdminGenerationActionRoutes>[0]>
  }
  takedowns: {
    query: RouteCapabilities<Parameters<typeof createAdminTakedownQueryRoutes>[0]>
    actions: RouteCapabilities<Parameters<typeof createAdminTakedownActionRoutes>[0]>
  }
  operations: RouteCapabilities<Parameters<typeof createAdminOperationsRoutes>[0]>
  emails: RouteCapabilities<Parameters<typeof createAdminEmailRoutes>[0]>
}

/** 原生与默认Workers挂完整相同路由；仅默认路径延迟装配平台依赖。 */
export function createAdminRoutes<E extends HttpAppContext = HttpAppContext>(provided: AdminRouteDependencies) {
  const routes = new Hono<E>()
  routes.use('*', async (c, next) => {
    requireAdmin(c)
    await next()
  })
  routes.route('/', createAdminUserQueryRoutes<E>(provided.users.query))
  routes.route('/', createAdminUserMutationRoutes<E>(provided.users.mutation))
  routes.route('/', createAdminOrderQueryRoutes<E>(provided.orders.query))
  routes.route('/', createAdminOrderActionRoutes<E>(provided.orders.actions))
  routes.route('/', createAdminOrderRefundRoutes<E>(provided.orders.refunds))
  routes.route('/', createAdminReportRoutes<E>(provided.reports))
  routes.route('/', createAdminRedeemRoutes<E>(provided.redeem))
  routes.route('/', createAdminReferralRoutes<E>(provided.referrals))
  {
    routes.route('/', createSettingsAdminRoutes<E>(provided.settings))
    routes.route('/', createProbeAdminRoutes<E>(provided.probes))
  }
  routes.route('/', createAdminStatsRoutes<E>(provided.stats))
  routes.route('/', createAdminGenerationQueryRoutes<E>(provided.generations.query))
  routes.route('/', createAdminGenerationActionRoutes<E>(provided.generations.actions))
  routes.route('/', createAdminTakedownQueryRoutes<E>(provided.takedowns.query))
  routes.route('/', createAdminTakedownActionRoutes<E>(provided.takedowns.actions))
  routes.route('/', createAdminOperationsRoutes<E>(provided.operations))
  routes.route('/', createAdminEmailRoutes<E>(provided.emails))
  return routes
}
