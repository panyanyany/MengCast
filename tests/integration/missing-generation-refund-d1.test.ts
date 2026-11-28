import { createD1GenerationFailureStore } from '../../src/server/platform/database/d1-generation-failure-store'
import { registerMissingRefundContract } from './missing-generation-refund-contract'

/** 仅观察真实batch驱动错误；不替换SQL、结果或异常，也不包装成假D1能力。 */
registerMissingRefundContract('d1', (h, observe) => {
  const original = h.d1!
  const db = new Proxy(original, { get(target, key) {
    if (key === 'batch') return async (statements: D1PreparedStatement[]) => {
      try { return await target.batch(statements) } catch (error) { observe?.(error); throw error }
    }
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  return createD1GenerationFailureStore(db)
})
