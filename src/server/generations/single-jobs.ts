import type { PrepareOutput } from './output-processing'
import { singlePollDelay } from './poll-delay'
import type { GenerationRow, UploadRow } from '../domain/rows'
import type { MediaSigningConfiguration } from '../media-signatures'
import type { NotificationDependencies } from '../notifications'
import type { QueueCapability, StorageCapability } from '../platform/contracts'
import type { InitialVideoSubmissionProvider, VideoProvider } from '../video/types'
import type { InitialSubmissionDependencies } from './initial-submission-service'
import type { GenerationPollStore } from './poll-store'
import type { GenerationCompletionStore } from './completion-store'
import type { GenerationFailureStore } from './failure-store'
import type { OutputWriter } from './output-download'
import { createSingleInitialSubmission } from './single-initial-submission'
import { pollSingleGeneration } from './single-poll'
import { nowIso, randomToken } from '../util'

/** 平台只提供真实读写；共用业务连接、时间及轮询延迟只维护一次。 */
export interface SingleJobStores extends Pick<InitialSubmissionDependencies, 'store' | 'start' | 'receipt' | 'unknown' | 'application'> {
  readGeneration(id: string): Promise<GenerationRow | null>
  readUpload(id: string): Promise<UploadRow | null>
  poll: GenerationPollStore
  completion: GenerationCompletionStore
  failure: GenerationFailureStore
}
export interface SingleJobOptions {
  config: MediaSigningConfiguration
  providerId: 'fal' | 'nanoapi' | 'yir'
  provider: VideoProvider & InitialVideoSubmissionProvider
  storage: StorageCapability
  writer: OutputWriter
  queue: QueueCapability
  notifications: NotificationDependencies
  prepareOutput?: PrepareOutput
  outputTransport?: typeof fetch
}

/** 初提与轮询使用同一组能力；不在每次poll时重新构造无状态store。 */
export function createSingleJobs(stores: SingleJobStores, options: SingleJobOptions) {
  const { providerId, provider, queue, notifications } = options
  const submit = createSingleInitialSubmission({ ...stores, config: options.config, providerId, provider,
    now: nowIso, newToken: () => randomToken(24),
    enqueuePoll: id => queue.enqueue({ kind: 'poll', generationId: id }, singlePollDelay(providerId)) })
  return { submit, poll: (id: string) => pollSingleGeneration({ providerId, provider,
    submission: stores.store, poll: stores.poll, completion: stores.completion, failure: stores.failure,
    writer: options.writer, objects: options.storage, queue, notifications,
    prepareOutput: options.prepareOutput, outputTransport: options.outputTransport, now: nowIso }, id) }
}
