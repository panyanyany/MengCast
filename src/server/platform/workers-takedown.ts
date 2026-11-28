import { resolveNotificationDependencies } from './workers-notifications'
import { createD1TakedownResolutionDependencies } from './d1-takedown-resolution'

/** 默认Workers完整装配；原生R2流与删除原样委派，不让业务持有Env。 */
export function createWorkersTakedownResolutionDependencies(env: Env) {
  return createD1TakedownResolutionDependencies({
    database: env.DB,
    notifications: resolveNotificationDependencies(env),
    objects: {
      async get(key) {
        const object = await env.MEDIA.get(key)
        return object ? { body: object.body, size: object.size,
          contentType: object.httpMetadata?.contentType ?? null } : null
      },
      async delete(key) { await env.MEDIA.delete(key) },
    },
  })
}
