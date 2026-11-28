import { createD1MediaCleanupCaptureStore } from '../../src/server/platform/database/d1-media-cleanup-capture-store'
import { registerMediaCleanupInheritanceContract } from './media-cleanup-inheritance-contract'

// 仅观测真实D1 batch抛出的驱动对象；共享合同仍执行实际SQL和约束。
registerMediaCleanupInheritanceContract('d1', (h, observe) => createD1MediaCleanupCaptureStore(new Proxy(h.d1!, { get(target, key) {
  if (key === 'batch') return async (statements: D1PreparedStatement[]) => {
    try { return await target.batch(statements) } catch (error) { observe?.(error); throw error }
  }
  const value = Reflect.get(target, key)
  return typeof value === 'function' ? value.bind(target) : value
} })))
