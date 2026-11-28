import { createD1VisitStatsStore } from './database/visit-stats-store'
import { createCloudflareRateLimit } from './rate-limit'
import type { AppContext } from '../types'

import * as shared from '../routes/diagnostics'
import type { DiagnosticsRouteDependencies } from '../routes/diagnostics'

function defaultDependencies(env: Env): DiagnosticsRouteDependencies {
  const limiter = createCloudflareRateLimit(env.AUTH_LIMITER)
  return {
    trustedMetadata: request => ({ clientIp: request.headers.get("cf-connecting-ip") ?? "local",
      country: request.headers.get("cf-ipcountry") }),
    store: createD1VisitStatsStore(env.DB),
    limit: async key => (await limiter.limit(key)).success,
  }
}

/** Workers逐请求装配，显式能力继续调用同一公共工厂。 */
export function createDiagnosticsRoutes(provided?: DiagnosticsRouteDependencies) {
  return shared.createDiagnosticsRoutes<AppContext>(provided ?? (c => defaultDependencies(c.env)))
}

export const diagnosticsRoutes = createDiagnosticsRoutes()
