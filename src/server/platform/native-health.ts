import { postgresErrorLogValue } from '../postgres-diagnostics'
import { createPostgresDatabase, type PostgresConnection } from './database/postgres'
import type { ApiRedis } from './redis-api'

export interface DependencyReadiness {
  ok: boolean
  live: true
  dependencies: { database: 'ready' | 'unavailable'; redis: 'ready' | 'unavailable' }
}
/** 存活与依赖就绪分别表达；只发送无配置的状态，原异常及堆栈留在服务端日志。 */
export function createNativeHealthProbe(database: PostgresConnection, redis: ApiRedis) {
  return async (): Promise<DependencyReadiness> => {
    const results = await Promise.allSettled([createPostgresDatabase(database).execute('SELECT 1'), redis.run(client => client.ping())])
    const dependencies: DependencyReadiness['dependencies'] = { database: 'ready', redis: 'ready' }
    for (const [index, name] of (['database', 'redis'] as const).entries()) {
      const result = results[index]!
      if (result.status === 'rejected') {
        dependencies[name] = 'unavailable'
        console.error(`[health] ${name} unavailable`, postgresErrorLogValue(result.reason))
      }
    }
    return { ok: results.every(result => result.status === 'fulfilled'), live: true, dependencies }
  }
}
