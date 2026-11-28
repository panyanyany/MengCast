import { createPostgresDatabase } from '../../src/server/platform/database/postgres'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { Queue, QueueEvents } from 'bullmq'
import Redis from 'ioredis'
import { expect, it, vi } from 'vitest'
import { integrationTargets } from '../../vitest.integration.config'
import { createBullMqWorker, videoRetryDelay } from '../../src/server/platform/bullmq-worker'
import { createBullMqQueue } from '../../src/server/platform/bullmq-queue'
import { createApiRedis } from '../../src/server/platform/redis-api'
import type { VideoJobMessage } from '../../src/server/platform/queue'

/** 隔离真实Redis队列；借用连接与blocking duplicate的关闭责任分别核对。 */
async function fixture(handle: (message: VideoJobMessage) => Promise<void>) {
  const url = integrationTargets(process.env).redisUrl
  const prefix = `consumer-${randomUUID()}`
  const client = new Redis(url, { maxRetriesPerRequest: null })
  const errors: Error[] = []
  client.on('error', error => errors.push(error))
  const api = createApiRedis(url)
  const queue = new Queue('video', { prefix, connection: client })
  const events = new QueueEvents('video', { prefix, connection: client })
  const worker = createBullMqWorker(client, { queueName: 'video', prefix, process: handle, onError: error => errors.push(error) })
  events.on('error', error => errors.push(error))
  const blocking = await worker.waitUntilReady()
  await Promise.all([queue.waitUntilReady(), events.waitUntilReady()])
  return {
    client, queue, events, worker, blocking, errors,
    producer: createBullMqQueue(api, { queueName: 'video', prefix }),
    /** 先停领取，再关闭事件监听及队列；只清理本例前缀。 */
    async close() {
      try {
        await worker.close()
        await events.close()
        await queue.obliterate({ force: true })
      } finally {
        try { await queue.close(); await api.close() } finally {
          const ended = client.status === 'end' ? Promise.resolve() : once(client, 'end')
          client.disconnect()
          await ended
        }
      }
    },
  }
}

it('生产重试延迟为20秒起步并封顶300秒，拒绝无效策略参数', () => {
  expect([1, 2, 4, 5, 100].map(n => videoRetryDelay(n))).toEqual([20_000, 40_000, 160_000, 300_000, 300_000])
  expect(videoRetryDelay(1, 1)).toBe(2)
  for (const n of [0, -1, NaN, 1.5]) expect(() => videoRetryDelay(n)).toThrow('Invalid video retry delay')
  expect(() => videoRetryDelay(1, 0)).toThrow('Invalid video retry delay')
})

it('真实失败11次才耗尽且保留failed供后继持久移交', async () => {
  let calls = 0
  const failure = new Error('provider-temporary')
  const f = await fixture(async () => { calls++; throw failure })
  const originals: Error[] = []
  f.worker.on('failed', (_job, error) => originals.push(error))
  try {
    // 只缩短本例运输backoff基数；实际总次数仍为生产11次。
    const job = await f.queue.add('submit', { kind: 'submit', generationId: 'retry' }, {
      attempts: 11, backoff: { type: 'video', delay: 1 }, removeOnFail: false,
    })
    await expect(job.waitUntilFinished(f.events, 12_000)).rejects.toThrow('provider-temporary')
    const stored = await f.queue.getJob(job.id!)
    expect(await stored?.getState()).toBe('failed')
    expect(stored?.attemptsMade).toBe(11)
    expect(stored?.failedReason).toBe(failure.message)
    expect(stored?.stacktrace?.some(stack => stack.includes('provider-temporary'))).toBe(true)
    expect(calls).toBe(11)
    expect(originals).toHaveLength(11)
    expect(originals.every(error => error === failure)).toBe(true)
    expect((await f.queue.getFailed()).map(item => item.id)).toEqual([job.id])
    expect(f.errors).toEqual([])
  } finally { await f.close() }
}, 15_000)

it('数据库业务原错经过消费出口后，Redis与失败日志只保留安全诊断', async () => {
  const driverError = Object.assign(new Error('fixture-private-query'), { code: '22012', severity: 'ERROR' })
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const database = createPostgresDatabase({ async query() { throw driverError } })
  const f = await fixture(async () => {
    try { await database.execute('SELECT 1') }
    catch (error) {
      expect(error).toBe(driverError)
      throw error
    }
  })
  try {
    const job = await f.queue.add('submit', { kind: 'submit', generationId: 'private-query' }, {
      attempts: 2, backoff: { type: 'video', delay: 1 }, removeOnFail: false,
    })
    await expect(job.waitUntilFinished(f.events, 5000)).rejects.toThrow('PostgreSQL query failed (22012')
    const stored = await f.queue.getJob(job.id!)
    expect(stored?.attemptsMade).toBe(2)
    expect(stored?.failedReason).toMatch(/22012/)
    expect(JSON.stringify(stored?.stacktrace)).not.toContain('fixture-private-query')
    expect(log.mock.calls.some(call => call[2] instanceof Error && call[2].message.includes('22012'))).toBe(true)
    expect(log.mock.calls.some(call => call[2] === driverError)).toBe(false)
  } finally {
    try { await f.close() } finally { log.mockRestore() }
  }
})

it('非法payload被strict parser拒绝且不会调用业务handler', async () => {
  let calls = 0
  const f = await fixture(async () => { calls++ })
  try {
    const job = await f.queue.add('bad', { kind: 'unknown', generationId: 'x', extra: true }, { removeOnFail: false })
    await expect(job.waitUntilFinished(f.events, 3000)).rejects.toThrow('Invalid video job message')
    expect(calls).toBe(0)
    const stored = await f.queue.getJob(job.id!)
    expect(stored?.data).toEqual({ kind: 'unknown', generationId: 'x', extra: true })
    expect(await stored?.getState()).toBe('failed')
    expect(f.errors).toEqual([])
  } finally { await f.close() }
})

it('pending poll另投真实延迟消息，当前消息成功且不消耗失败重试', async () => {
  const seen: VideoJobMessage[] = []
  const f = await fixture(async message => {
    seen.push(message)
    if (seen.length === 1) await f.producer.enqueue(message, 0.2)
  })
  try {
    const first = await f.queue.add('poll', { kind: 'poll', generationId: 'pending' }, {
      attempts: 11, backoff: { type: 'video', delay: 10_000 },
    })
    await first.waitUntilFinished(f.events, 3000)
    // 队列事件完成后读取持久队列，不能用sleep猜第二条已执行。
    await expect.poll(async () => (await f.queue.getCompleted()).length, { timeout: 4000 }).toBe(2)
    const completed = await f.queue.getCompleted()
    expect(new Set(completed.map(job => job.id)).size).toBe(2)
    expect(completed.every(job => job.attemptsMade === 1)).toBe(true)
    expect(await f.queue.getFailed()).toEqual([])
    expect(seen).toEqual([{ kind: 'poll', generationId: 'pending' }, { kind: 'poll', generationId: 'pending' }])
    expect(f.errors).toEqual([])
  } finally { await f.close() }
})

it('Worker关闭自有blocking连接但保留宿主连接，并拒绝API重试策略', async () => {
  const f = await fixture(async () => {})
  try {
    expect(f.blocking).not.toBe(f.client)
    expect(f.blocking.options.maxRetriesPerRequest).toBeNull()
    await f.worker.close()
    await f.worker.close()
    expect(f.blocking.status).toBe('end')
    expect(await f.client.ping()).toBe('PONG')
    const bounded = new Redis(integrationTargets(process.env).redisUrl, { lazyConnect: true, maxRetriesPerRequest: 0 })
    try {
      expect(() => createBullMqWorker(bounded, {
        queueName: 'video', prefix: 'unused', process: async () => {}, onError: error => { throw error },
      })).toThrow('Invalid consumer Redis retry policy')
    } finally { bounded.disconnect() }
    expect(f.errors).toEqual([])
  } finally { await f.close() }
})
