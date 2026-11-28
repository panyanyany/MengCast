import { verifyUploadSignature } from '../media'
import { serveR2Object } from './workers-media'
import { createD1GenerationAccessStore } from './database/generation-access-store'
import { findSharedGeneration } from './workers-shares'
import type { AppContext } from '../types'
import { createMediaRoutes as createSharedRoutes, type MediaRouteDependencies } from '../routes/media'

function defaultDependencies(env: Env): MediaRouteDependencies {
  return {
    store: createD1GenerationAccessStore(env.DB),
    findShared: id => findSharedGeneration(env, id),
    verifyUpload: (id, exp, sig) => verifyUploadSignature(env, id, exp, sig),
    serveObject: (key, request, options) => serveR2Object(env.MEDIA, key, request, options),
  }
}

/** Workers默认入口逐请求装配；完整显式能力也复用同一公共工厂。 */
export function createMediaRoutes(provided?: MediaRouteDependencies) {
  return createSharedRoutes<AppContext>(provided ?? (c => defaultDependencies(c.env)))
}

export const mediaRoutes = createMediaRoutes()
