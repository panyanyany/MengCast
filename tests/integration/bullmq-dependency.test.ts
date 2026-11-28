import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { Queue, QueueEvents, Worker } from 'bullmq'
import Redis from 'ioredis'
import { expect, it } from 'vitest'
import { integrationTargets } from '../../vitest.integration.config'
import { parseVideoJobMessage, type VideoJobMessage } from '../../src/server/platform/queue'

/** 真实功能探针只证明依赖兼容；不替代业务退款、付费幂等或宿主恢复验收。 */
it('BullMQ通过隔离Redis执行即时及延迟消息，并关闭全部自有连接', async () => {
  const url = integrationTargets(process.env).redisUrl
  const prefix = `bullmq-probe-${randomUUID()}`
  // 消费和事件连接允许阻塞；生产者与它们共享实例，但不共享连接策略。
  const producer = new Redis(url, {
    maxRetriesPerRequest: 0, retryStrategy: null, connectTimeout: 1000, commandTimeout: 1000,
  })
  const consumer = new Redis(url, { maxRetriesPerRequest: null, connectTimeout: 1000 })
  const observer = new Redis(url, { maxRetriesPerRequest: null, connectTimeout: 1000 })
  const errors: Error[] = []
  for (const client of [producer, consumer, observer]) client.on('error', error => errors.push(error))
  const queue = new Queue<VideoJobMessage>('video', { prefix, connection: producer })
  const events = new QueueEvents('video', { prefix, connection: observer })
  const seen: { message: VideoJobMessage; at: number }[] = []
  const worker = new Worker<VideoJobMessage>('video', async job => {
    const message = parseVideoJobMessage(job.data)
    seen.push({ message, at: Date.now() })
    return message
  }, { prefix, connection: consumer, autorun: false })
  worker.on('error', error => errors.push(error))
  events.on('error', error => errors.push(error))
  let running: Promise<void> | undefined
  try {
    await Promise.all([queue.waitUntilReady(), events.waitUntilReady(), worker.waitUntilReady()])
    const immediateMessage: VideoJobMessage = { kind: 'submit', generationId: 'probe-immediate' }
    const delayedMessage: VideoJobMessage = { kind: 'poll', generationId: 'probe-delayed' }
    const immediate = await queue.add('video', immediateMessage)
    const delayed = await queue.add('video', delayedMessage, { delay: 500 })
    expect(await immediate.getState()).toBe('waiting')
    expect(await delayed.getState()).toBe('delayed')
    expect(await queue.getJobCounts('waiting', 'delayed')).toMatchObject({ waiting: 1, delayed: 1 })
    const immediateFinished = immediate.waitUntilFinished(events, 8000)
    const delayedFinished = delayed.waitUntilFinished(events, 8000)
    running = worker.run()
    const results = await Promise.all([immediateFinished, delayedFinished])
    expect(results).toEqual([immediateMessage, delayedMessage])
    expect(await immediate.getState()).toBe('completed')
    expect(await delayed.getState()).toBe('completed')
    expect(seen.map(item => item.message)).toEqual([immediateMessage, delayedMessage])
    // 使用实际执行时刻证明延迟，不以sleep或仅入队选项代替执行证据。
    expect(seen[1].at).toBeGreaterThanOrEqual(delayed.timestamp + 500)
    const persisted = await queue.getJob(delayed.id!)
    expect(persisted?.processedOn).toBeGreaterThanOrEqual(delayed.timestamp + 500)
    expect(persisted?.attemptsMade).toBe(1)
    expect(errors).toEqual([])
  } finally {
    // 仅删除随机prefix内本队列；先停消费者，再清理队列并关闭外部自有连接。
    try {
      await worker.close()
      if (running) await running
      await queue.obliterate({ force: true })
    } finally {
      try {
        await Promise.all([events.close(), queue.close()])
      } finally {
        await Promise.all([producer, consumer, observer].map(async client => {
          const ended = client.status === 'end' ? Promise.resolve() : once(client, 'end')
          try { if (client.status === 'ready') await client.quit() } finally {
            client.disconnect()
            await ended
          }
        }))
      }
    }
  }
  expect(worker.isRunning()).toBe(false)
  expect([producer.status, consumer.status, observer.status]).toEqual(['end', 'end', 'end'])
  expect(errors).toEqual([])
}, 15_000)
