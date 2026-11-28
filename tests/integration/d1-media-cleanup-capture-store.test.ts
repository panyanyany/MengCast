import { createD1MediaCleanupCaptureStore } from '../../src/server/platform/database/d1-media-cleanup-capture-store'
import { registerMediaCleanupCaptureContract } from './media-cleanup-capture-contract'

// 仅观测真实D1 batch抛出的驱动对象；共享合同仍执行实际SQL和约束。
registerMediaCleanupCaptureContract('d1', (h, observe) => createD1MediaCleanupCaptureStore(new Proxy(h.d1!, { get(target, key) {
  if (key === 'batch') return async (statements: D1PreparedStatement[]) => {
    try { return await target.batch(statements) } catch (error) { observe?.(error); throw error }
  }
  const value = Reflect.get(target, key)
  return typeof value === 'function' ? value.bind(target) : value
} })))
