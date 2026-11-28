import { createD1MediaCleanupCaptureStore } from '../../src/server/platform/database/d1-media-cleanup-capture-store'
import { registerMediaRetentionOutputInheritanceContract } from './media-retention-output-inheritance-contract'
import { registerMediaRetentionOutputInheritanceErrorContract } from './media-retention-output-inheritance-error-contract'
import type { RetentionOutputInheritanceFactory } from './media-retention-output-inheritance-contract'

/** 注册真实D1；错误合同仅透明观测原生驱动，不替代capture。 */
const factory: RetentionOutputInheritanceFactory = native => {
  if (!native.d1) throw new Error('D1 output inheritance requires a real database')
  return createD1MediaCleanupCaptureStore(native.d1)
}
registerMediaRetentionOutputInheritanceContract('d1', factory)
registerMediaRetentionOutputInheritanceErrorContract('d1', factory)
