import { createPostgresMediaCleanupCaptureStore } from '../../src/server/platform/database/postgres-media-cleanup-capture-store'
import { registerMediaRetentionOutputInheritanceContract } from './media-retention-output-inheritance-contract'
import { registerMediaRetentionOutputInheritanceErrorContract } from './media-retention-output-inheritance-error-contract'
import type { RetentionOutputInheritanceFactory } from './media-retention-output-inheritance-contract'

/** 注册真实PG；错误合同仅透明观测原生驱动，不替代capture或事务。 */
const factory: RetentionOutputInheritanceFactory = native => {
  if (!native.pool) throw new Error('Postgres output inheritance requires a real database')
  return createPostgresMediaCleanupCaptureStore(native.pool)
}
registerMediaRetentionOutputInheritanceContract('postgres', factory)
registerMediaRetentionOutputInheritanceErrorContract('postgres', factory)
