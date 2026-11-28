import { createD1MediaRetentionFinishStore } from '../../src/server/platform/database/d1-media-retention-finish-store'
import { registerMediaRetentionFinishContract, type RetentionFinishNative } from './media-retention-finish-contract'

/** 共享合同必须使用真实原生D1，不提供模拟阶段或业务结果。 */
function factory(native: RetentionFinishNative) {
  if (!native.d1) throw new Error('D1 retention finish contract requires a real D1 handle')
  return createD1MediaRetentionFinishStore(native.d1)
}

registerMediaRetentionFinishContract('d1', factory)
