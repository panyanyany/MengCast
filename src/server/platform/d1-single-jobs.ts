import { createSingleJobs, type SingleJobOptions } from '../generations/single-jobs'
import type { GenerationRow, UploadRow } from '../types'
import type { OutputWriter } from '../generations/output-download'
import { createD1Database } from './database/d1'
import { createD1GenerationSubmissionStore } from './database/d1-generation-submission-store'
import { createD1GenerationStartStore } from './database/d1-generation-start-store'
import { createD1SubmissionReceiptStore } from './database/d1-submission-receipt-store'
import { createD1SubmissionUnknownStore } from './database/d1-submission-unknown-store'
import { createD1SubmissionApplicationStore } from './database/d1-submission-application-store'
import { createD1GenerationPollStore } from './database/d1-generation-poll-store'
import { createD1GenerationCompletionStore } from './database/generation-completion-store'
import { createD1GenerationFailureStore } from './database/d1-generation-failure-store'

/** 平台装配只提供D1原生能力，共用业务连接交single-jobs。 */
export function createD1SingleJobs(options: Omit<SingleJobOptions, 'writer'> & {
  db: D1Database
  writer: OutputWriter
}) {
  const { db } = options
  const database = createD1Database(db)
  return createSingleJobs({
    readGeneration: id => database.first<GenerationRow>('SELECT * FROM generations WHERE id=?', [id]),
    readUpload: id => database.first<UploadRow>('SELECT * FROM uploads WHERE id=?', [id]),
    store: createD1GenerationSubmissionStore(db), start: createD1GenerationStartStore(db),
    receipt: createD1SubmissionReceiptStore(db), unknown: createD1SubmissionUnknownStore(db),
    application: createD1SubmissionApplicationStore(db), poll: createD1GenerationPollStore(db),
    completion: createD1GenerationCompletionStore(db), failure: createD1GenerationFailureStore(db),
  }, { ...options, writer: options.writer })
}
