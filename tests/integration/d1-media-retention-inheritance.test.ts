import { createD1MediaCleanupCaptureStore } from '../../src/server/platform/database/d1-media-cleanup-capture-store'
import { registerMediaRetentionInheritanceContract } from './media-retention-inheritance-contract'
import { registerMediaRetentionInheritanceErrorContract } from './media-retention-inheritance-error-contract'

/** 共享合同只注册真实D1能力，驱动错误观察由合同透明包装原生句柄。 */
const factory = (native: { d1?: D1Database }) => {
  if (!native.d1) throw new Error('D1 retention inheritance requires a real database')
  return createD1MediaCleanupCaptureStore(native.d1)
}
registerMediaRetentionInheritanceContract('d1', factory)
registerMediaRetentionInheritanceErrorContract('d1', factory)
