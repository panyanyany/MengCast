import { createPostgresTakedownRecoveryStore } from '../../src/server/platform/database/postgres-takedown-recovery-store'
import { registerTakedownRecoveryStoreContract, type RecoveryStoreFactory } from './takedown-recovery-store-contract'

/** 直接传真实PG连接池，沿其query能力执行，不伪装D1或环境。 */
const factory: RecoveryStoreFactory = native => {
  if (!native.pool) throw new Error('Postgres recovery test requires the actual connection pool')
  return createPostgresTakedownRecoveryStore(native.pool)
}
registerTakedownRecoveryStoreContract('postgres', factory)
