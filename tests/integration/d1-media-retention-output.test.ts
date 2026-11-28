import { createD1MediaRetentionOutputStore } from '../../src/server/platform/database/d1-media-retention-output-store'
import { registerMediaRetentionOutputContract, type RetentionOutputNative } from './media-retention-output-contract'
import { registerMediaRetentionOutputErrorContract } from './media-retention-output-error-contract'

/** 两合同复用同一真实D1原生句柄，不提供假结果或替代实现。 */
function factory(native: RetentionOutputNative) {
  if (!native.d1) throw new Error('D1 output retention contract requires a real D1 handle')
  return createD1MediaRetentionOutputStore(native.d1)
}

registerMediaRetentionOutputContract('d1', factory)
registerMediaRetentionOutputErrorContract('d1', factory)
