import type { PrepareOutput } from '../generations/output-processing'
import type { Pool } from 'pg'
import { createVideoJobHandlers, type SubmissionRecovery } from '../generations/video-job-handlers'
import type { GenerationRow } from '../types'
import type { MediaSigningConfiguration } from '../media-signatures'
import type { VideoConfiguration } from '../video'
import type { NotificationDependencies } from '../notifications'
import type { QueueCapability, StorageCapability } from './contracts'
import type { VideoJobHandlers } from './queue'
import { createFalProvider } from '../video/fal'
import { createNanoapiProvider } from '../video/nanoapi'
import { createYirProvider } from '../video/yir'
import { createPostgresDatabase } from './database/postgres'
import { createPostgresGenerationSubmissionStore } from './database/postgres-generation-submission-store'
import { createPostgresSingleJobs } from './postgres-single-jobs'
import { createPostgresYirJobs } from './postgres-yir-jobs'
import { createPostgresMockJobs } from './postgres-mock-jobs'

/** 分派使用持久provider/stage；当前全站开关不能重解释旧任务或授予再次付费许可。 */
export function createPostgresVideoJobHandlers(options: {
  prepareOutput?: PrepareOutput
  pool: Pool; config: MediaSigningConfiguration; video: VideoConfiguration
  storage: StorageCapability; queue: QueueCapability; notifications: NotificationDependencies
  reportUnknown(generationId: string, provider: string): void
  transport?: typeof fetch; outputTransport?: typeof fetch
}): VideoJobHandlers & { restoreSubmission(id: string): Promise<SubmissionRecovery> } {
  const database = createPostgresDatabase(options.pool), submissions = createPostgresGenerationSubmissionStore(options.pool)
  const providers = { fal: createFalProvider(options.video, options.transport), nanoapi: createNanoapiProvider(options.video, options.transport),
    yir: createYirProvider({ ...options.video, ...options.config }, options.transport) }
  const singles = { fal: createPostgresSingleJobs({ ...options, providerId: 'fal', provider: providers.fal }),
    nanoapi: createPostgresSingleJobs({ ...options, providerId: 'nanoapi', provider: providers.nanoapi }),
    yir: createPostgresSingleJobs({ ...options, providerId: 'yir', provider: providers.yir }) }
  const yir = createPostgresYirJobs({ ...options, yirKey: options.video.YIR_API_KEY ?? '' }), mock = createPostgresMockJobs(options)
  const read = (id: string) => database.first<GenerationRow>('SELECT * FROM generations WHERE id=$1', [id])
  return createVideoJobHandlers({ readGeneration: read, readInitial: id => submissions.readInitial(id),
    singles, yir, mock, reportUnknown: options.reportUnknown })
}
