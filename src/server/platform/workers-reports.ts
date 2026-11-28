import { Hono } from 'hono'
import type { AppContext } from '../types'
import type { AdminReportQueryStore, AdminOrderExportQueryStore } from '../admin-report-query-store'
import { createD1AdminReportQueryStore, createD1AdminOrderExportQueryStore } from './database/admin-report-query-store'

import * as shared from '../reports'

/** Workers后台按请求装配原生存储，不缓存用户或权限。 */
export function createAdminReportQueryRoutes(provided?: { store: AdminReportQueryStore }) {
  return shared.createAdminReportQueryRoutes<AppContext>(provided ?? (c => ({ store: createD1AdminReportQueryStore(c.env.DB) })))
}

/** Workers后台按请求装配原生存储，不缓存用户或权限。 */
export function createAdminOrderExportRoutes(provided?: { store: AdminOrderExportQueryStore }) {
  return shared.createAdminOrderExportRoutes<AppContext>(provided ?? (c => ({ store: createD1AdminOrderExportQueryStore(c.env.DB) })))
}

/** 默认组合完整提供两组能力，禁止部分缺省回退。 */
export function createAdminReportRoutes(provided?: { reports: AdminReportQueryStore; orders: AdminOrderExportQueryStore }) {
  return shared.createAdminReportRoutes<AppContext>(provided ?? (c => ({ reports: createD1AdminReportQueryStore(c.env.DB), orders: createD1AdminOrderExportQueryStore(c.env.DB) })))
}

/** 旧后台挂载入口仅组合默认Workers工厂。 */
export function registerReportRoutes(routes: Hono<AppContext>) { routes.route('/', createAdminReportRoutes()) }
