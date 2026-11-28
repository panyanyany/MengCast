import type { PrepareOutput } from '../generations/output-processing'
import type { MediaSigningConfiguration } from '../media-signatures'
import type { NotificationDependencies } from '../notifications'
import type { GenerationRow, UploadRow } from '../types'
import type { QueueCapability, StorageCapability } from './contracts'
import { nowIso, randomToken } from '../util'
import { createYirJobs } from '../generations/yir-jobs'
import type { OutputWriter } from '../generations/output-download'
import { createD1Database } from './database/d1'
import { createD1GenerationSubmissionStore } from './database/d1-generation-submission-store'
import { createD1GenerationStartStore } from './database/d1-generation-start-store'
import { createD1SubmissionReceiptStore, createD1VideoSubmissionReceiptStore } from './database/d1-submission-receipt-store'
import { createD1SubmissionUnknownStore, createD1VideoSubmissionUnknownStore } from './database/d1-submission-unknown-store'
import { createD1SubmissionApplicationStore } from './database/d1-submission-application-store'
import { createD1SceneFileStore } from './database/d1-scene-file-store'
import { createD1VideoSubmissionStore } from './database/d1-video-submission-store'
import { createD1VideoSubmissionApplicationStore } from './database/d1-video-submission-application-store'
import { createD1GenerationPollStore } from './database/d1-generation-poll-store'
import { createD1GenerationFailureStore } from './database/d1-generation-failure-store'
import { createD1GenerationCompletionStore } from './database/generation-completion-store'

/** D1只组装原生stores；付费许可和阶段恢复完全沿共用持久服务，不调用旧paid-next。 */
export function createD1YirJobs(options: {
  db: D1Database; config: MediaSigningConfiguration; yirKey: string; queue: QueueCapability
  storage: StorageCapability; writer: OutputWriter; notifications: NotificationDependencies
  prepareOutput?: PrepareOutput
  transport?: typeof fetch; outputTransport?: typeof fetch
}) {
  const { db, config, queue, storage, notifications } = options, database = createD1Database(db)
  const submission = createD1GenerationSubmissionStore(db), files = createD1SceneFileStore(db)
  const video = createD1VideoSubmissionStore(db), poll = createD1GenerationPollStore(db)
  const failure = createD1GenerationFailureStore(db), newToken = () => randomToken(24)
  const enqueuePoll = async (id: string) => { await queue.enqueue({ kind: 'poll', generationId: id }, 20) }
  return createYirJobs({ config, yirKey: options.yirKey, transport: options.transport,
    initial: {
      readGeneration: id => database.first<GenerationRow>('SELECT * FROM generations WHERE id=?', [id]),
      readUpload: id => database.first<UploadRow>('SELECT * FROM uploads WHERE id=?', [id]), store: submission,
      start: createD1GenerationStartStore(db), receipt: createD1SubmissionReceiptStore(db),
      unknown: createD1SubmissionUnknownStore(db), application: createD1SubmissionApplicationStore(db),
      now: nowIso, newToken, enqueuePoll },
    scene: { poll, submission, store: files, failure, notifications, queue, now: nowIso, newToken },
    video: { store: video, files, receipt: createD1VideoSubmissionReceiptStore(db),
      unknown: createD1VideoSubmissionUnknownStore(db), application: createD1VideoSubmissionApplicationStore(db),
      now: nowIso, newToken, enqueuePoll },
    completion: { poll, submission, failure, notifications, completion: createD1GenerationCompletionStore(db),
      writer: options.writer, objects: storage, queue, prepareOutput: options.prepareOutput, outputTransport: options.outputTransport, now: nowIso } })
}
