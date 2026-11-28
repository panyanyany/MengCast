import { Hono } from 'hono'

import { createD1AdminGenerationQueryStore } from './database/admin-generation-query-store'
import { serveR2Object } from './workers-media'

import { createD1GenerationFailureStore } from './database/d1-generation-failure-store'
import { createD1AdminAuditStore } from './database/admin-audit-store'
import { notifyGenerationFinished } from './workers-notifications'
import type { AppContext } from '../types'
import * as shared from '../admin-routes/generations'
import type { AdminGenerationQueryDependencies, AdminGenerationActionDependencies } from '../admin-routes/generations'

/** Workers默认能力仅在请求到达共用工厂并通过权限后创建。 */
export function createAdminGenerationQueryRoutes(provided?: AdminGenerationQueryDependencies) {
  return shared.createAdminGenerationQueryRoutes<AppContext>(provided ?? (c => { const env = c.env; return ({
    store: createD1AdminGenerationQueryStore(env.DB),
    serveObject: (key, request, options) => serveR2Object(env.MEDIA, key, request, options),
  }) }))
}

/** Workers默认能力仅在请求到达共用工厂并通过权限后创建。 */
export function createAdminGenerationActionRoutes(provided?: AdminGenerationActionDependencies) {
  return shared.createAdminGenerationActionRoutes<AppContext>(provided ?? (c => { const env = c.env; return ({
      failure: { store: createD1GenerationFailureStore(env.DB), notifyFinished: generationId => notifyGenerationFinished(env, generationId) },
      audit: createD1AdminAuditStore(env.DB),
    }) }))
}

export const adminGenerationRoutes = new Hono<AppContext>().route('/', createAdminGenerationQueryRoutes()).route('/', createAdminGenerationActionRoutes())
