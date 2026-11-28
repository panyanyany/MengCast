import { createD1AdminOperationsStore, createD1AdminMessageStateStore } from './database/admin-operations-store'

import type { AppContext } from '../types'

import * as shared from '../admin-routes/operations'
import type { AdminOperationsDependencies } from '../admin-routes/operations'

/** Workers默认能力仅在请求到达共用工厂并通过权限后创建。 */
export function createAdminOperationsRoutes(dependencies?: AdminOperationsDependencies) {
  return shared.createAdminOperationsRoutes<AppContext>(dependencies ?? (c => { const env = c.env; return ({
    read: createD1AdminOperationsStore(env.DB), state: createD1AdminMessageStateStore(env.DB),
  }) }))
}
