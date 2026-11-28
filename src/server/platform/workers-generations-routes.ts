import { rateLimit } from './workers-http'
import { serveR2Object } from './workers-media'
import { getModerationProvider } from '../moderation'
import { createD1GenerationAccessStore } from './database/generation-access-store'

import type { AppContext } from '../types'

import { createGenerationRoutes as createSharedRoutes, type GenerationRouteDependencies } from '../routes/generations'

function defaultDependencies(env: Env): GenerationRouteDependencies {
  return {
    store: createD1GenerationAccessStore(env.DB),
    poster: {
      async put(key, bytes) { await env.MEDIA.put(key, bytes, { httpMetadata: { contentType: 'image/jpeg' } }) },
      async delete(key) { await env.MEDIA.delete(key) },
    },
    checkImage: input => getModerationProvider(env).checkImage(input),
    serveObject: (key, request, options) => serveR2Object(env.MEDIA, key, request, options),
    deleteObjects: keys => env.MEDIA.delete(keys),
    limitPosterUpload: userId => rateLimit(env.UPLOAD_LIMITER, userId),
  }
}

/** Workers默认入口逐请求装配；完整显式能力也复用同一公共工厂。 */
export function createGenerationRoutes(provided?: GenerationRouteDependencies) {
  return createSharedRoutes<AppContext>(provided ?? (c => defaultDependencies(c.env)))
}

export const generationRoutes = createGenerationRoutes()
