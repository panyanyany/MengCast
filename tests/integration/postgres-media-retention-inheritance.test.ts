import { createPostgresMediaCleanupCaptureStore } from '../../src/server/platform/database/postgres-media-cleanup-capture-store'
import { registerMediaRetentionInheritanceContract } from './media-retention-inheritance-contract'
import { registerMediaRetentionInheritanceErrorContract } from './media-retention-inheritance-error-contract'
import type { RetentionInheritanceNative } from './media-retention-inheritance-contract'

/** 注册真实PG连接；共享合同仅透明观察原生驱动错误，不替换领域能力。 */
const factory = (native: RetentionInheritanceNative) => {
  if (!native.pool) throw new Error('PostgreSQL retention inheritance requires a real pool')
  return createPostgresMediaCleanupCaptureStore(native.pool)
}
registerMediaRetentionInheritanceContract('postgres', factory)
registerMediaRetentionInheritanceErrorContract('postgres', factory)
