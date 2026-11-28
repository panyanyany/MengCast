import { createSingleJobs, type SingleJobOptions } from '../generations/single-jobs'
import type { Pool } from 'pg'
import type { GenerationRow, UploadRow } from '../types'
import { outputWriterFromStorage } from '../generations/output-download'
import { createPostgresDatabase } from './database/postgres'
import { createPostgresGenerationSubmissionStore } from './database/postgres-generation-submission-store'
import { createPostgresGenerationStartStore } from './database/postgres-generation-start-store'
import { createPostgresSubmissionReceiptStore } from './database/postgres-submission-receipt-store'
import { createPostgresSubmissionUnknownStore } from './database/postgres-submission-unknown-store'
import { createPostgresSubmissionApplicationStore } from './database/postgres-submission-application-store'
import { createPostgresGenerationPollStore } from './database/postgres-generation-poll-store'
import { createPostgresGenerationCompletionStore } from './database/generation-completion-store'
import { createPostgresGenerationFailureStore } from './database/postgres-generation-failure-store'

/** 平台装配只提供Postgres原生能力，共用业务连接交single-jobs。 */
export function createPostgresSingleJobs(options: Omit<SingleJobOptions, 'writer'> & {
  pool: Pool
  
}) {
  const { pool } = options
  const database = createPostgresDatabase(pool)
  return createSingleJobs({
    readGeneration: id => database.first<GenerationRow>('SELECT * FROM generations WHERE id=$1', [id]),
    readUpload: id => database.first<UploadRow>('SELECT * FROM uploads WHERE id=$1', [id]),
    store: createPostgresGenerationSubmissionStore(pool), start: createPostgresGenerationStartStore(pool),
    receipt: createPostgresSubmissionReceiptStore(pool), unknown: createPostgresSubmissionUnknownStore(pool),
    application: createPostgresSubmissionApplicationStore(pool), poll: createPostgresGenerationPollStore(pool),
    completion: createPostgresGenerationCompletionStore(pool), failure: createPostgresGenerationFailureStore(pool),
  }, { ...options, writer: outputWriterFromStorage(options.storage) })
}
