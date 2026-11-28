import { createD1AdminAuditStore } from './database/admin-audit-store'
import { createWorkersEmailDependencies, workersEmailConfig as emailConfig } from './workers-email'

import { createD1AdminEmailQueryStore } from './database/admin-email-query-store'

import type { AppContext } from '../types'

import * as shared from '../admin-routes/emails'
import type { AdminEmailQueryDependencies, AdminEmailActionDependencies } from '../admin-routes/emails'

/** Workers默认能力仅在请求到达共用工厂并通过权限后创建。 */
export function createAdminEmailQueryRoutes(provided?: AdminEmailQueryDependencies) {
  return shared.createAdminEmailQueryRoutes<AppContext>(provided ?? (c => { const env = c.env; return ({
      store: createD1AdminEmailQueryStore(env.DB), emailConfigured: () => Boolean(emailConfig(env)),
    }) }))
}

/** Workers默认能力仅在请求到达共用工厂并通过权限后创建。 */
export function createAdminEmailActionRoutes(provided?: AdminEmailActionDependencies) {
  return shared.createAdminEmailActionRoutes<AppContext>(provided ?? (c => { const env = c.env; return ({
      email: createWorkersEmailDependencies(env),
      audit: createD1AdminAuditStore(env.DB),
    }) }))
}

/** Workers默认能力仅在请求到达共用工厂并通过权限后创建。 */
export function createAdminEmailRoutes(provided?: { query: AdminEmailQueryDependencies; actions: AdminEmailActionDependencies }) {
  return shared.createAdminEmailRoutes<AppContext>(provided ?? (c => { const env = c.env; return ({ query: { store: createD1AdminEmailQueryStore(env.DB), emailConfigured: () => Boolean(emailConfig(env)) }, actions: { email: createWorkersEmailDependencies(env), audit: createD1AdminAuditStore(env.DB) } }) }))
}

export const adminEmailRoutes = createAdminEmailRoutes()
