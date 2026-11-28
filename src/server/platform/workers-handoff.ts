import { createHandoffRoutes, sweepHandoff } from '../handoff'
import { createHandoffStore } from './database/handoff-store'
import { createD1Database } from './database/d1'
import { createCloudflareStorage } from './cloudflare-storage'
import { rateLimit } from './workers-http'
import type { AppContext } from '../types'

/** Workers只负责原生绑定与可信平台IP，不让共用业务读取Env。 */
function dependencies(env: Env) {
  return { store: createHandoffStore(createD1Database(env.DB), 'd1'), objects: createCloudflareStorage(env.MEDIA),
    limit: (request: Request) => rateLimit(env.UPLOAD_LIMITER, `handoff:${request.headers.get('cf-connecting-ip') ?? 'local'}`) }
}
export const handoffRoutes = createHandoffRoutes<AppContext>(c => dependencies(c.env))
/** 使用现有Workers调度入口恢复过期中转对象。 */
export const sweepWorkersHandoff = (env: Env) => sweepHandoff(dependencies(env))
