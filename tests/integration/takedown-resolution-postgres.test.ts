import { resolveTakedown } from '../../src/server/takedown-resolution'
import { registerTakedownResolutionActionContract } from './takedown-resolution-action-contract'
import { registerTakedownResolutionRecoveryContract } from './takedown-resolution-recovery-contract'

// 同一真实服务工厂注册动作与恢复合同，不替换原生依赖或返回值。
registerTakedownResolutionActionContract('postgres', deps => command => resolveTakedown(deps, command))
registerTakedownResolutionRecoveryContract('postgres', deps => command => resolveTakedown(deps, command))
