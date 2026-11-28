import { createWorkersOutputProcessing } from '../platform/workers-output-processing'
import { createVideoJobHandlers } from './video-job-handlers'
import type { VideoJobHandlers } from '../platform/queue'
import type { GenerationRow } from '../types'
import { createD1GenerationSubmissionStore } from '../platform/database/d1-generation-submission-store'
import { createD1SingleJobs } from '../platform/d1-single-jobs'
import { createD1YirJobs } from '../platform/d1-yir-jobs'
import { createCloudflareStorage, createCloudflareOutputWriter } from '../platform/cloudflare-storage'
import { resolveNotificationDependencies } from '../platform/workers-notifications'
import { createFalProvider } from '../video/fal'
import { createNanoapiProvider } from '../video/nanoapi'
import { createYirProvider } from '../video/yir'

/** Workers只接原生D1/R2/队列；历史provider和阶段由共用持久规则决定。 */
export function createWorkersVideoJobHandlers(env: Env, mock: VideoJobHandlers) {
  const options = { prepareOutput: createWorkersOutputProcessing(env), db: env.DB, config: env, storage: createCloudflareStorage(env.MEDIA),
    writer: createCloudflareOutputWriter(env.MEDIA), notifications: resolveNotificationDependencies(env),
    queue: { async enqueue(message: Parameters<Env['VIDEO_QUEUE']['send']>[0], delaySeconds?: number) {
      await env.VIDEO_QUEUE.send(message, delaySeconds === undefined ? undefined : { delaySeconds })
    } } }
  const providers = { fal: createFalProvider(env), nanoapi: createNanoapiProvider(env), yir: createYirProvider(env) }
  return createVideoJobHandlers({
    readGeneration: id => env.DB.prepare('SELECT * FROM generations WHERE id=?').bind(id).first<GenerationRow>(),
    readInitial: createD1GenerationSubmissionStore(env.DB).readInitial,
    singles: { fal: createD1SingleJobs({ ...options, providerId: 'fal', provider: providers.fal }),
      nanoapi: createD1SingleJobs({ ...options, providerId: 'nanoapi', provider: providers.nanoapi }),
      yir: createD1SingleJobs({ ...options, providerId: 'yir', provider: providers.yir }) },
    yir: createD1YirJobs({ ...options, yirKey: env.YIR_API_KEY ?? '' }), mock,
    reportUnknown: (generationId, provider) => console.error('provider submission outcome unknown', { generationId, provider }),
  })
}
