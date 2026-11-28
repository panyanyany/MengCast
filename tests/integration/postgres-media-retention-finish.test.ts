import { createPostgresMediaRetentionFinishStore } from '../../src/server/platform/database/postgres-media-retention-finish-store'
import { registerMediaRetentionFinishContract, type RetentionFinishNative } from './media-retention-finish-contract'

/** 共享合同必须使用真实PostgreSQL专用事务，不提供模拟阶段或业务结果。 */
function factory(native: RetentionFinishNative) {
  if (!native.pool) throw new Error('PostgreSQL retention finish contract requires a real pool')
  return createPostgresMediaRetentionFinishStore(native.pool)
}

registerMediaRetentionFinishContract('postgres', factory)
