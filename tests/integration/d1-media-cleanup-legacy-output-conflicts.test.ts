import { createD1MediaCleanupCaptureStore } from '../../src/server/platform/database/d1-media-cleanup-capture-store'
import { registerMediaCleanupLegacyOutputConflictContract } from './media-cleanup-legacy-output-conflict-contract'

/** 透明观测真实batch的原始错误；不改SQL、参数、结果或错误对象。 */
registerMediaCleanupLegacyOutputConflictContract('d1', (h, observe) => createD1MediaCleanupCaptureStore(
  new Proxy(h.d1!, { get(target, key) {
    if (key === 'batch') return async (statements: D1PreparedStatement[]) => {
      try { return await target.batch(statements) } catch (error) { observe?.(error); throw error }
    }
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? value.bind(target) : value
  } }),
))
