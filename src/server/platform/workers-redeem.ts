import { createD1AdminRedeemQueryStore } from './database/admin-redeem-query-store'
import type { AdminRedeemStore, AdminRedeemQueryStore } from '../admin-redeem-store'
import { createD1AdminRedeemStore } from './database/d1-admin-redeem-store'
import { Hono } from 'hono'
import { createD1RedeemStore } from './database/d1-redeem-store'

import type { RedeemStore } from '../redeem-store'
import type { AppContext } from '../types'

import * as shared from '../redeem'

/** Workers后台按请求装配原生存储，不缓存用户或权限。 */
export function createAdminRedeemWriteRoutes(provided?: { store: AdminRedeemStore }) {
  return shared.createAdminRedeemWriteRoutes<AppContext>(provided ?? (c => ({ store: createD1AdminRedeemStore(c.env.DB) })))
}

/** Workers后台按请求装配原生存储，不缓存用户或权限。 */
export function createAdminRedeemQueryRoutes(provided?: { store: AdminRedeemQueryStore }) {
  return shared.createAdminRedeemQueryRoutes<AppContext>(provided ?? (c => ({ store: createD1AdminRedeemQueryStore(c.env.DB) })))
}

/** 默认组合完整提供两组能力，禁止部分缺省回退。 */
export function createAdminRedeemRoutes(provided?: { query: AdminRedeemQueryStore; write: AdminRedeemStore }) {
  return shared.createAdminRedeemRoutes<AppContext>(provided ?? (c => ({ query: createD1AdminRedeemQueryStore(c.env.DB), write: createD1AdminRedeemStore(c.env.DB) })))
}

/** 旧后台挂载入口仅组合默认Workers工厂。 */
export function registerRedeemAdminRoutes(routes: Hono<AppContext>) { routes.route('/', createAdminRedeemRoutes()) }

/** 旧D1兑换入口只转换原生存储，使用同一兑换业务。 */
export function redeemCode(source: D1Database | RedeemStore, userId: string, code: string) {
  return shared.redeemCode('redeem' in source ? source : createD1RedeemStore(source), userId, code)
}
