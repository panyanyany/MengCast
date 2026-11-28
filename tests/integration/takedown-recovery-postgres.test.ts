import { runTakedownRecovery } from '../../src/server/takedown-recovery'
import { registerTakedownRecoveryActionContract, type RecoveryFactory } from './takedown-recovery-action-contract'
import { registerTakedownRecoveryErrorContract } from './takedown-recovery-error-contract'

const factory: RecoveryFactory = deps => input => runTakedownRecovery(deps, input)
registerTakedownRecoveryActionContract('postgres', factory)
registerTakedownRecoveryErrorContract('postgres', factory)
