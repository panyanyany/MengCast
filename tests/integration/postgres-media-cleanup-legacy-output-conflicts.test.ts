import { createPostgresMediaCleanupCaptureStore } from '../../src/server/platform/database/postgres-media-cleanup-capture-store'
import { registerMediaCleanupLegacyOutputConflictContract } from './media-cleanup-legacy-output-conflict-contract'

/** 透明观测真实专用client.query的driver错误，release仍归原生事务边界。 */
registerMediaCleanupLegacyOutputConflictContract('postgres', (h, observe) => createPostgresMediaCleanupCaptureStore({
  async connect() {
    const client = await h.pool!.connect()
    return new Proxy(client, { get(target, key) {
      if (key === 'query') return async (sql: string, parameters?: unknown[]) => {
        try { return await target.query(sql, parameters) } catch (error) { observe?.(error); throw error }
      }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    } })
  },
}))
