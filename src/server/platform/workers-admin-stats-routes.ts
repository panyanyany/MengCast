import { createD1AdminStatsStore } from './database/admin-stats-store'
import { getSettings } from './workers-settings'
import { configIssues } from '../runtime-config'

import type { AppContext } from '../types'
import * as shared from '../admin-routes/stats'
import type { AdminStatsDependencies } from '../admin-routes/stats'

/** Workers默认能力仅在请求到达共用工厂并通过权限后创建。 */
export function createAdminStatsRoutes(dependencies?: AdminStatsDependencies) {
  return shared.createAdminStatsRoutes<AppContext>(dependencies ?? (c => { const env = c.env; return ({
      store: createD1AdminStatsStore(env.DB),
      readSettings: () => getSettings(env),
      configSummary: provider => configIssues(env, provider),
    }) }))
}
