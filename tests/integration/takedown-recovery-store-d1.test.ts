import { createD1TakedownRecoveryStore } from '../../src/server/platform/database/d1-takedown-recovery-store'
import { registerTakedownRecoveryStoreContract, type RecoveryStoreFactory } from './takedown-recovery-store-contract'

/** 完整真实D1句柄来自共享原生设施，不伪造环境或替代SQL。 */
const factory: RecoveryStoreFactory = native => {
  if (!native.d1) throw new Error('D1 recovery test requires the actual D1 handle')
  return createD1TakedownRecoveryStore(native.d1)
}
registerTakedownRecoveryStoreContract('d1', factory)
