import { createVerifyRoutes } from '../routes/verify'
import { createVerifyQuery } from './database/verify-store'
import { createD1Database } from './database/d1'
import { handoffRoutes } from './workers-handoff'
import { createGeneration } from './workers-generation'

import { rateLimit } from './workers-http'

import { getSettings } from './workers-settings'
import type { AppContext } from '../types'

import { activeVideoProviderId } from '../video'

import { createD1GenerationCreatePreflightStore } from './database/d1-generation-create-preflight-store'
import * as shared from '../routes/generation-create'
import type { GenerationRequestDependencies } from '../routes/generation-create'

function defaultGenerationDependencies(env: Env): GenerationRequestDependencies {
  return { preflight: createD1GenerationCreatePreflightStore(env.DB), loadSettings: () => getSettings(env),
    limit: id => rateLimit(env.GENERATE_LIMITER, id), providerId: () => activeVideoProviderId(env),
    create: input => createGeneration(env, input) }
}

/** Workers逐请求装配，显式能力继续调用同一公共工厂。 */
export function createGenerationRequestRoutes(provided?: GenerationRequestDependencies) {
  return shared.createGenerationRequestRoutes<AppContext>(provided ?? (c => defaultGenerationDependencies(c.env)))
}

import { createWorkersUploadDependencies } from './workers-uploads'
export const generationCreateRoutes = shared.createUploadRoutes<AppContext>(c => createWorkersUploadDependencies(c.env)).route('/', createGenerationRequestRoutes()).route('/', handoffRoutes)

// 公开证明沿相同限流及数据库装配，不挂载到静态站。
generationCreateRoutes.route('/', createVerifyRoutes<AppContext>(c => ({ find: createVerifyQuery(createD1Database(c.env.DB), 'd1'), limit: request => rateLimit(c.env.AUTH_LIMITER, `verify:${request.headers.get('cf-connecting-ip') ?? 'local'}`) })))
