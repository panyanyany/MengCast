import { createPostgresGenerationSubmissionStore } from '../../src/server/platform/database/postgres-generation-submission-store'
import { initialSubmissionContract } from './submission-initial-contract'

// 同一业务合同运行真实PG，不借用D1占位符或假Env。
initialSubmissionContract('postgres', h => createPostgresGenerationSubmissionStore(h.pool!))
