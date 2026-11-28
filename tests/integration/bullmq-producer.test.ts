import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, connect, type Socket } from 'node:net'
import { Queue, Worker } from 'bullmq'
import Redis, { ReplyError } from 'ioredis'
import { expect, it } from 'vitest'
import { integrationTargets } from '../../vitest.integration.config'
import { createBullMqQueue } from '../../src/server/platform/bullmq-queue'
import { createApiRedis, RedisUnavailableError } from '../../src/server/platform/redis-api'
import { parseVideoJobMessage } from '../../src/server/platform/queue'

const message = { kind: 'poll', generationId: 'same-generation' } as const

/** 每例只拥有随机前缀队列，观察连接不借用生产者生命周期。 */
async function fixture() {
  const url = integrationTargets(process.env).redisUrl
  const prefix = `producer-${randomUUID()}`
  const api = createApiRedis(url, { connectTimeoutMs: 250, commandTimeoutMs: 250 })
  const client = new Redis(url, { maxRetriesPerRequest: null })
  client.on('error', () => {})
  const queue = new Queue('video', { prefix, connection: client })
  await queue.waitUntilReady()
  return {
    url, prefix, api, client, queue,
    producer: createBullMqQueue(api, { prefix, queueName: 'video' }),
    /** 不清理其他队列；即使断言失败也释放包装与自有连接。 */
    async close() {
      try { await api.close(); await queue.obliterate({ force: true }) } finally {
        try { await queue.close() } finally {
          const ended = client.status === 'end' ? Promise.resolve() : once(client, 'end')
          client.disconnect()
          await ended
        }
      }
    },
  }
}

/** 本例代理只切断本例连接；仍连接批准的真实Redis，不操作服务进程。 */
async function proxy(url: string, silent = false) {
  const target = new URL(url)
  const upstreamPort = Number(target.port)
  const sockets = new Set<Socket>()
  let available = true
  let closing = false
  const track = (socket: Socket) => {
    socket.setNoDelay(true)
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    return socket
  }
  const server = createServer(incoming => {
    if (closing) { incoming.destroy(); return }
    track(incoming)
    if (!available) { incoming.destroy(); return }
    if (silent) { incoming.resume(); return }
    const upstream = track(connect({ host: target.hostname, port: upstreamPort }))
    incoming.pipe(upstream).pipe(incoming)
    incoming.on('close', () => upstream.destroy())
    upstream.on('close', () => incoming.destroy())
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing proxy port')
  target.port = String(address.port)
  return {
    url: target.toString(),
    cut() { available = false; for (const socket of sockets) socket.destroy() },
    restore() { available = true },
    async close() {
      closing = true
      const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      const ended = [...sockets].map(socket => new Promise<void>(resolve => {
        socket.once('close', resolve)
        socket.destroy()
      }))
      await Promise.all(ended)
      await closed
      expect(sockets.size).toBe(0)
    },
  }
}

it('实际持久化重复消息且自动ID不同，连续并发enqueue保留外部连接', async () => {
  const f = await fixture()
  try {
    await f.producer.enqueue(message)
    const firstClient = await f.api.run(async client => client)
    await Promise.all([f.producer.enqueue(message), f.producer.enqueue({ kind: 'submit', generationId: 'other' })])
    const jobs = await f.queue.getJobs(['waiting'])
    expect(jobs).toHaveLength(3)
    for (const job of jobs) {
      expect(job.opts.attempts).toBe(11)
      expect(job.opts.backoff).toEqual({ type: 'video', delay: 10_000 })
      expect(job.opts.removeOnFail).toBe(false)
    }
    expect(new Set(jobs.map(job => job.id)).size).toBe(3)
    expect(jobs.map(job => job.data)).toEqual(expect.arrayContaining([message, message, { kind: 'submit', generationId: 'other' }]))
    expect(await f.api.run(async client => client === firstClient)).toBe(true)
    expect(await f.api.run(client => client.ping())).toBe('PONG')
  } finally { await f.close() }
})

it('delay秒转毫秒，真实Worker延迟执行而非消耗失败次数', async () => {
  const f = await fixture()
  const observed: { at: number; data: unknown }[] = []
  const errors: Error[] = []
  const worker = new Worker('video', async job => {
    observed.push({ at: Date.now(), data: parseVideoJobMessage(job.data) })
  }, { prefix: f.prefix, connection: f.client, autorun: false })
  worker.on('error', error => errors.push(error))
  try {
    await worker.waitUntilReady()
    await f.producer.enqueue(message, 0.5)
    const jobs = await f.queue.getJobs(['delayed'])
    expect(jobs).toHaveLength(1)
    const job = jobs[0]
    expect(job.opts.delay).toBe(500)
    const completed = new Promise<void>((resolve, reject) => {
      worker.once('completed', () => resolve())
      worker.once('failed', (_job, error) => reject(error))
    })
    const running = worker.run()
    try {
      await completed
      expect(await job.getState()).toBe('completed')
      expect(observed).toHaveLength(1)
      expect(observed[0].data).toEqual(message)
      expect(observed[0].at).toBeGreaterThanOrEqual(job.timestamp + 500)
      expect((await f.queue.getJob(job.id!))?.attemptsMade).toBe(1)
    } finally { await worker.close(); await running }
    expect(errors).toEqual([])
  } finally { await worker.close(); await f.close() }
}, 10_000)

it.each([-1, NaN, Infinity, Number.MAX_SAFE_INTEGER])('非法delay %s在Redis命令前拒绝', async delay => {
  const f = await fixture()
  try {
    await f.api.close()
    await expect(f.producer.enqueue(message, delay)).rejects.toThrow('Invalid queue delay')
    expect(await f.queue.getJobCounts('waiting', 'delayed')).toMatchObject({ waiting: 0, delayed: 0 })
  } finally { await f.close() }
})

it('严格拒绝非法消息和配置，不访问Redis', async () => {
  const f = await fixture()
  try {
    await f.api.close()
    // JSON边界模拟实际不可信内部payload，不伪造数据库或财务环境。
    const bad = JSON.parse('{"kind":"poll","generationId":"x","extra":true}')
    await expect(f.producer.enqueue(bad)).rejects.toThrow('Invalid video job message')
    expect(() => createBullMqQueue(f.api, { queueName: 'bad:name', prefix: f.prefix })).toThrow('Invalid queue options')
    expect(() => createBullMqQueue(f.api, { queueName: 'video', prefix: '' })).toThrow('Invalid queue options')
    expect(await f.queue.getJobCounts('waiting')).toMatchObject({ waiting: 0 })
  } finally { await f.close() }
})

it('实际代理断连有界失败，同producer恢复新session再持久化', async () => {
  const f = await fixture()
  const net = await proxy(f.url)
  const api = createApiRedis(net.url, { connectTimeoutMs: 200, commandTimeoutMs: 200 })
  const producer = createBullMqQueue(api, { queueName: 'video', prefix: f.prefix })
  try {
    expect(await api.run(client => client.ping())).toBe('PONG')
    await producer.enqueue(message)
    const old = await api.run(async client => client)
    const ended = once(old, 'end')
    net.cut()
    await ended
    const started = performance.now()
    await expect(producer.enqueue(message)).rejects.toBeInstanceOf(RedisUnavailableError)
    expect(performance.now() - started).toBeLessThan(2500)
    net.restore()
    await producer.enqueue(message)
    expect(await api.run(async client => client === old)).toBe(false)
    expect(await f.queue.getJobs(['waiting'])).toHaveLength(2)
  } finally { await api.close(); await net.close(); await f.close() }
}, 10_000)

it('静默端点超时保留cause/stack，关闭后不建立新连接', async () => {
  const f = await fixture()
  const net = await proxy(f.url, true)
  const api = createApiRedis(net.url, { connectTimeoutMs: 150, commandTimeoutMs: 150 })
  const producer = createBullMqQueue(api, { queueName: 'video', prefix: f.prefix })
  try {
    const started = performance.now()
    const failure: unknown = await producer.enqueue(message).catch(error => error)
    expect(failure).toBeInstanceOf(RedisUnavailableError)
    if (!(failure instanceof RedisUnavailableError)) throw new Error('Expected unavailable error')
    expect(failure.cause).toBeInstanceOf(Error)
    expect(failure.stack).toBeTruthy()
    expect(performance.now() - started).toBeLessThan(2500)
    await api.close()
    await expect(producer.enqueue(message)).rejects.toBeInstanceOf(RedisUnavailableError)
    expect(await f.queue.getJobs(['waiting', 'delayed'])).toHaveLength(0)
  } finally { await api.close(); await net.close(); await f.close() }
}, 10_000)

/** 实际Redis类型冲突是协议/数据错误，不能伪装成依赖暂时不可用。 */
it('真实Redis WRONGTYPE保留原ReplyError及stack', async () => {
  const f = await fixture()
  const waitKey = f.queue.toKey('wait')
  try {
    await f.client.set(waitKey, 'wrong-type')
    const failure: unknown = await f.producer.enqueue(message).catch(error => error)
    expect(failure).toBeInstanceOf(ReplyError)
    expect(failure).not.toBeInstanceOf(RedisUnavailableError)
    if (!(failure instanceof Error) || !(failure instanceof ReplyError)) throw new Error('Expected Redis reply error')
    expect(failure.message).toContain('WRONGTYPE')
    expect(failure.stack).toBeTruthy()
    expect(await f.api.run(client => client.ping())).toBe('PONG')
  } finally {
    try { await f.client.del(waitKey) } finally { await f.close() }
  }
})
