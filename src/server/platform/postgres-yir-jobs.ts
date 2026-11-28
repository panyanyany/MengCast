import type { PrepareOutput } from '../generations/output-processing'
import type { Pool } from 'pg'
import type { MediaSigningConfiguration } from '../media-signatures'
import type { NotificationDependencies } from '../notifications'
import type { GenerationRow, UploadRow } from '../types'
import type { QueueCapability, StorageCapability } from './contracts'
import { nowIso, randomToken } from '../util'
import { createYirJobs } from '../generations/yir-jobs'
import { outputWriterFromStorage } from '../generations/output-download'
import { createPostgresDatabase } from './database/postgres'
import { createPostgresGenerationSubmissionStore } from './database/postgres-generation-submission-store'
import { createPostgresGenerationStartStore } from './database/postgres-generation-start-store'
import { createPostgresSubmissionReceiptStore, createPostgresVideoSubmissionReceiptStore } from './database/postgres-submission-receipt-store'
import { createPostgresSubmissionUnknownStore, createPostgresVideoSubmissionUnknownStore } from './database/postgres-submission-unknown-store'
import { createPostgresSubmissionApplicationStore } from './database/postgres-submission-application-store'
import { createPostgresSceneFileStore } from './database/postgres-scene-file-store'
import { createPostgresVideoSubmissionStore } from './database/postgres-video-submission-store'
import { createPostgresVideoSubmissionApplicationStore } from './database/postgres-video-submission-application-store'
import { createPostgresGenerationPollStore } from './database/postgres-generation-poll-store'
import { createPostgresGenerationFailureStore } from './database/postgres-generation-failure-store'
import { createPostgresGenerationCompletionStore } from './database/generation-completion-store'

/** PG只组装原生stores；付费许可和阶段恢复完全沿共用持久服务，不调用旧paid-next。 */
export function createPostgresYirJobs(options: {
  pool: Pool; config: MediaSigningConfiguration; yirKey: string; queue: QueueCapability
  storage: StorageCapability; notifications: NotificationDependencies
  prepareOutput?: PrepareOutput
  transport?: typeof fetch; outputTransport?: typeof fetch
}) {
  const { pool, config, queue, storage, notifications } = options, database = createPostgresDatabase(pool)
  const submission = createPostgresGenerationSubmissionStore(pool), files = createPostgresSceneFileStore(pool)
  const video = createPostgresVideoSubmissionStore(pool), poll = createPostgresGenerationPollStore(pool)
  const failure = createPostgresGenerationFailureStore(pool), newToken = () => randomToken(24)
  const enqueuePoll = async (id: string) => { await queue.enqueue({ kind: 'poll', generationId: id }, 20) }
  return createYirJobs({ config, yirKey: options.yirKey, transport: options.transport,
    initial: {
      readGeneration: id => database.first<GenerationRow>('SELECT * FROM generations WHERE id=$1', [id]),
      readUpload: id => database.first<UploadRow>('SELECT * FROM uploads WHERE id=$1', [id]), store: submission,
      start: createPostgresGenerationStartStore(pool), receipt: createPostgresSubmissionReceiptStore(pool),
      unknown: createPostgresSubmissionUnknownStore(pool), application: createPostgresSubmissionApplicationStore(pool),
      now: nowIso, newToken, enqueuePoll },
    scene: { poll, submission, store: files, failure, notifications, queue, now: nowIso, newToken },
    video: { store: video, files, receipt: createPostgresVideoSubmissionReceiptStore(pool),
      unknown: createPostgresVideoSubmissionUnknownStore(pool), application: createPostgresVideoSubmissionApplicationStore(pool),
      now: nowIso, newToken, enqueuePoll },
    completion: { poll, submission, failure, notifications, completion: createPostgresGenerationCompletionStore(pool),
      writer: outputWriterFromStorage(storage), objects: storage, queue, prepareOutput: options.prepareOutput, outputTransport: options.outputTransport, now: nowIso } })
}
