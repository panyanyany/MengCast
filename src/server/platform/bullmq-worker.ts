import { postgresErrorForTransport } from '../postgres-diagnostics'
import { Worker } from 'bullmq'
import type Redis from 'ioredis'
import { parseVideoJobMessage, type VideoJobMessage } from './queue'

/** 保留Worker消息重试的首次20秒及300秒上限，运输次数不是业务attempts。 */
export function videoRetryDelay(attemptsMade: number, baseMs = 10_000): number {
  if (!Number.isSafeInteger(attemptsMade) || attemptsMade < 1
    || !Number.isSafeInteger(baseMs) || baseMs < 1) throw new Error('Invalid video retry delay')
  return Math.min(300_000, baseMs * 2 ** attemptsMade)
}

/** 消费者借用宿主专用连接；原生Worker自行拥有和关闭blocking duplicate。 */
export function createBullMqWorker(client: Redis, options: {
  queueName: string
  prefix: string
  process(message: VideoJobMessage): Promise<void>
  autorun?: boolean
  onError(error: Error): void
}) {
  const { queueName, prefix } = options
  if (!queueName.trim() || queueName.includes(':') || !prefix.trim()) throw new Error('Invalid queue options')
  if (client.options.maxRetriesPerRequest !== null) throw new Error('Invalid consumer Redis retry policy')
  const worker = new Worker<VideoJobMessage>(queueName, async job => {
    // BullMQ 在 failed 事件前持久化错误，必须在消费函数出口脱敏。
    try {
      await options.process(parseVideoJobMessage(job.data))
    } catch (error) {
      throw postgresErrorForTransport(error) ?? error
    }
  }, {
    connection: client, prefix, autorun: options.autorun ?? true,
    settings: {
      backoffStrategy(attemptsMade, type, _error, job) {
        const backoff = job?.opts.backoff
        if (type !== 'video' || typeof backoff !== 'object' || typeof backoff.delay !== 'number') {
          throw new Error('Invalid video backoff')
        }
        return videoRetryDelay(attemptsMade, backoff.delay)
      },
    },
  })
  worker.on('failed', (job, error) => {
    // 仅记录受控身份，不输出 job.data 中可能混入的正文、凭据或签名地址。
    console.error('Video queue job failed', {
      queue: queueName, jobId: job?.id, generationId: job?.data?.generationId,
      kind: job?.data?.kind, attemptsMade: job?.attemptsMade,
    }, error)
  })
  worker.on('error', options.onError)
  return worker
}
