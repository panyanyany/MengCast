import { createD1MediaCleanupFinishStore } from '../../src/server/platform/database/d1-media-cleanup-finish-store'
import { registerMediaCleanupFinishContract } from './media-cleanup-finish-contract'

// 共享合同执行真实D1 batch；只观测原始驱动异常，不替换行、约束或错误。
registerMediaCleanupFinishContract('d1', (h, observe) => createD1MediaCleanupFinishStore(new Proxy(h.d1!, { get(target, key) {
  if (key === 'batch') return async (statements: D1PreparedStatement[]) => {
    try {
      return await target.batch(statements)
    } catch (error) {
      observe?.(error)
      throw error
    }
  }
  const value = Reflect.get(target, key)
  return typeof value === 'function' ? value.bind(target) : value
} })))
