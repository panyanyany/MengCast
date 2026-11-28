import type { AdminAdjustmentStore } from '../admin-credit-store'
import type { AdminUserMutationStore } from '../admin-user-mutation-store'
import { createD1AdminAdjustmentStore } from './database/d1-admin-credit-store'
import { createD1AdminUserMutationStore } from './database/d1-admin-user-mutation-store'
import type { AdminUserQueryStore } from '../admin-user-query-store'
import { createD1AdminUserQueryStore } from './database/admin-user-query-store'
import { Hono } from 'hono'

import type { AppContext } from '../types'

import * as shared from '../admin-routes/users'

/** Workers默认能力仅在请求到达共用工厂并通过权限后创建。 */
export function createAdminUserQueryRoutes(store?: AdminUserQueryStore) {
  return shared.createAdminUserQueryRoutes<AppContext>(store ?? (c => { const env = c.env; return (createD1AdminUserQueryStore(env.DB)) }))
}

/** Workers默认能力仅在请求到达共用工厂并通过权限后创建。 */
export function createAdminUserMutationRoutes(dependencies?: { mutations: AdminUserMutationStore; adjustment: AdminAdjustmentStore }) {
  return shared.createAdminUserMutationRoutes<AppContext>(dependencies ?? (c => { const env = c.env; return ({ adjustment: createD1AdminAdjustmentStore(env.DB), mutations: createD1AdminUserMutationStore(env.DB) }) }))
}

export const adminUserRoutes = new Hono<AppContext>().route('/', createAdminUserQueryRoutes()).route('/', createAdminUserMutationRoutes())
