import { createPostgresMediaRetentionOutputStore } from '../../src/server/platform/database/postgres-media-retention-output-store'
import { registerMediaRetentionOutputContract, type RetentionOutputNative } from './media-retention-output-contract'
import { registerMediaRetentionOutputErrorContract } from './media-retention-output-error-contract'

/** 两份合同复用真实PG专用事务工厂，不提供驱动替身或假结果。 */
function factory(native: RetentionOutputNative) {
  if (!native.pool) throw new Error('Postgres output retention contract requires a real pool')
  return createPostgresMediaRetentionOutputStore(native.pool)
}

registerMediaRetentionOutputContract('postgres', factory)
registerMediaRetentionOutputErrorContract('postgres', factory)
