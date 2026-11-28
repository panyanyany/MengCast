import { expect } from 'vitest'
import { createPostgresMediaCleanupCaptureStore } from '../../src/server/platform/database/postgres-media-cleanup-capture-store'
import { registerMediaCleanupInheritanceContract } from './media-cleanup-inheritance-contract'

// 共享合同执行真实SQL；只观测驱动异常和专用连接释放，不替换数据或错误。
registerMediaCleanupInheritanceContract('postgres', (h, observe) => {
  let acquired = 0, released = 0
  const store = createPostgresMediaCleanupCaptureStore({ async connect() {
    const client = await h.pool!.connect()
    acquired++
    return new Proxy(client, { get(target, key) {
      if (key === 'query') return async (sql: string, parameters?: unknown[]) => {
        try {
          return await target.query(sql, parameters)
        } catch (error) {
          observe?.(error)
          throw error
        }
      }
      if (key === 'release') return (discard?: boolean) => {
        released++
        target.release(discard)
      }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    } })
  } })
  return {
    async captureReport(command) {
      try {
        return await store.captureReport(command)
      } finally {
        // 成功、业务资格拒绝和真实尾约束失败都必须归还本次连接。
        expect(acquired).toBeGreaterThan(0)
        expect(released).toBe(acquired)
      }
    },
  }
})
