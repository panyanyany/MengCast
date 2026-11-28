import type { JobRecoveryStore } from '../../job-recovery'
import type { GenerationRow } from '../../types'
import { createPostgresDatabase, type PostgresConnection } from './postgres'
import { createPostgresGenerationSubmissionStore } from './postgres-generation-submission-store'

/** 使用原生SQL只读候选；50条上限及严格时间边界与默认Workers一致。 */
export function createPostgresJobRecoveryStore(connection: PostgresConnection & Parameters<typeof createPostgresGenerationSubmissionStore>[0]): JobRecoveryStore {
  const database = createPostgresDatabase(connection)
  return { scanStale: before => database.query<GenerationRow>(`SELECT * FROM generations
    WHERE status IN ('queued','processing') AND removed_at IS NULL AND expired_at IS NULL AND updated_at < $1 ORDER BY updated_at LIMIT 50`, [before]),
    readInitial: createPostgresGenerationSubmissionStore(connection).readInitial }
}
