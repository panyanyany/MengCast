import { applyTakedownResolutionEffects } from '../../src/server/takedown-resolution-effects'
import { takedownResolutionEffectsContract } from './takedown-resolution-effects-contract'

// 同一真实实现注册双库合同，不替换原生审计、通知或决议结果。
takedownResolutionEffectsContract('postgres', deps => (result, identity) =>
  applyTakedownResolutionEffects(deps, result, identity))
