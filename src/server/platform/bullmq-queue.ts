import { Queue } from 'bullmq'
import type { QueueCapability } from './contracts'
import type { ApiRedis } from './redis-api'
import { parseVideoJobMessage } from './queue'

/** 生产者仅持有连接能力；Redis连接及关闭顺序由宿主管理。 */
export function createBullMqQueue(redis: ApiRedis, options: { queueName: string; prefix: string }): QueueCapability {
  const { queueName, prefix } = options
  if (typeof queueName !== 'string' || !queueName.trim() || queueName.includes(':')
    || typeof prefix !== 'string' || !prefix.trim()) throw new Error('Invalid queue options')
  return {
    async enqueue(payload, delaySeconds = 0) {
      const message = parseVideoJobMessage(payload)
      const delay = delaySeconds * 1000
      if (!Number.isFinite(delaySeconds) || delaySeconds < 0 || !Number.isSafeInteger(delay)) {
        throw new Error('Invalid queue delay')
      }
      await redis.run(async client => {
        // 每次绑定当前session，避免恢复后仍使用旧连接；不异步写入额外meta。
        const queue = new Queue(queueName, { connection: client, prefix, skipMetasUpdate: true })
        let observed: Error | undefined
        queue.on('error', error => { observed ??= error })
        let failed = false
        let failure: unknown
        try {
          // 自动运输ID允许同一代任务连续poll；财务幂等由数据库业务门负责。
          await queue.add(message.kind, message, {
            delay, attempts: 11, backoff: { type: 'video', delay: 10_000 }, removeOnFail: false,
          })
          if (observed) throw observed
        } catch (error) {
          failed = true
          failure = error
        }
        // 外部Redis不归Queue所有；关闭包装失败也不能覆盖原始入队异常。
        try { await queue.close() } catch (error) {
          if (!failed) throw error
          console.error('BullMQ producer close failed', { queueName, generationId: message.generationId }, error)
        }
        if (failed) throw failure
      })
    },
  }
}
