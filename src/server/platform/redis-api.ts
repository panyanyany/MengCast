import Redis, { ReplyError } from 'ioredis'
import { RedisUnavailableError } from './redis-errors'

// 保留旧导入入口，HTTP只加载无连接依赖的错误合同。
export { RedisUnavailableError } from './redis-errors'

export interface ApiRedisOptions {
  connectTimeoutMs?: number
  commandTimeoutMs?: number
}
export interface ApiRedis {
  run<T>(command: (client: Redis) => Promise<T>): Promise<T>
  close(): Promise<void>
}

/** API不离线排队、不后台重连；消费者必须另行组装适合恢复的连接。 */
export function createApiRedis(url: string, options: ApiRedisOptions = {}): ApiRedis {
  const connectTimeout = options.connectTimeoutMs ?? 1000
  const commandTimeout = options.commandTimeoutMs ?? 1000
  if (![connectTimeout, commandTimeout].every(value => Number.isSafeInteger(value) && value > 0)) {
    throw new Error('Invalid Redis API timeout')
  }
  type Session = { client: Redis; connecting: Promise<void>; lastError?: Error }
  let session: Session | undefined
  let shutdown = false
  let closing: Promise<void> | undefined
  const active = new Set<Promise<unknown>>()
  const clients = new Set<Redis>()
  // 同一轮恢复共享连接promise，不启用后台重连或重放业务命令。
  const acquire = () => {
    if (shutdown) throw new RedisUnavailableError(new Error('Redis API connection closed'))
    if (!session) {
      const client = new Redis(url, { lazyConnect: true, enableOfflineQueue: false,
        retryStrategy: null, maxRetriesPerRequest: 0, connectTimeout, commandTimeout })
      const next: Session = { client, connecting: client.connect() }
      clients.add(client)
      client.once('end', () => clients.delete(client))
      client.on('error', error => { next.lastError = error })
      session = next
    }
    return session
  }
  return {
    run(command) {
      const task = (async () => {
        const current = acquire()
        try {
          await current.connecting
          return await command(current.client)
        } catch (error) {
          // 协议/程序错误原样抛出，不被历史网络错误掩盖。
          if (error instanceof ReplyError) throw error
          const failure = error instanceof Error && error.message === 'Connection is closed.'
            ? current.lastError ?? error : error
          const code = failure instanceof Error && 'code' in failure ? failure.code : undefined
          const unavailable = ['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN'].includes(String(code))
            || (error instanceof Error && ['Command timed out', 'Connection is closed.', 'Stream isn\'t writeable and enableOfflineQueue options is false'].includes(error.message))
          if (!unavailable) throw error
          // 只废弃出错session；旧请求迟到的catch不能销毁已经恢复的新连接。
          current.client.disconnect()
          if (session === current) session = undefined
          throw new RedisUnavailableError(failure)
        }
      })()
      active.add(task)
      void task.then(() => active.delete(task), () => active.delete(task))
      return task
    },
    close() {
      if (!closing) {
        shutdown = true
        const ended = [...clients].map(client => new Promise<void>(resolve => {
          if (client.status === 'end') { resolve(); return }
          client.once('end', () => resolve())
          client.disconnect()
        }))
        session = undefined
        // 关闭会取消自有Redis操作，并等待已登记请求结束；不允许后续恢复。
        closing = Promise.allSettled([...active, ...ended]).then(() => {})
      }
      return closing
    },
  }
}
