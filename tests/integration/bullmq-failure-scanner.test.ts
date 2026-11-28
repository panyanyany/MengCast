import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { Queue, QueueEvents, Worker } from 'bullmq'
import Redis, { ReplyError } from 'ioredis'
import { expect, it } from 'vitest'
import { replyGate } from './bullmq-recovery-support'
import { integrationTargets } from '../../vitest.integration.config'
import { createVideoFailureScanner } from '../../src/server/platform/bullmq-failure-scanner'
import { videoDeadLetterId } from '../../src/server/platform/bullmq-failures'

/** 实际Worker顺序产生failed；所有资源只归本例随机前缀所有。 */
async function fixture() {
  const url = integrationTargets(process.env).redisUrl
  const client = new Redis(url, { maxRetriesPerRequest: null })
  const prefix = `scanner-${randomUUID()}`
  const source = new Queue('video', { prefix, connection: client })
  const target = new Queue('video-dlq', { prefix, connection: client })
  const events = new QueueEvents('video', { prefix, connection: client })
  events.setMaxListeners(500)
  source.setMaxListeners(500)
  const worker = new Worker('video', async () => { throw new Error('seed-failed') }, { prefix, connection: client })
  const errors: unknown[] = []
  const onError = (error: Error) => { errors.push(error) }
  client.on('error', onError)
  source.on('error', onError)
  target.on('error', onError)
  events.on('error', onError)
  worker.on('error', onError)
  await Promise.all([source.waitUntilReady(), target.waitUntilReady(), events.waitUntilReady(), worker.waitUntilReady()])
  let sequence = 0
  return {
    url, prefix, client, source, target, errors,
    async seed(count: number, bad = false) {
      return Promise.all(Array.from({ length: count }, async () => {
        const id = `source-${String(sequence++).padStart(4, '0')}`
        const job = await source.add('poll', { kind: 'poll', generationId: id, ...(bad ? { extra: true } : {}) }, {
          jobId: id, attempts: 1, removeOnFail: false,
        })
        await expect(job.waitUntilFinished(events, 5000)).rejects.toThrow('seed-failed')
        return id
      }))
    },
    async close() {
      try {
        await worker.close()
        await events.close()
        await Promise.all([source.obliterate({ force: true }), target.obliterate({ force: true })])
      } finally {
        try { await Promise.all([source.close(), target.close()]) } finally {
          const ended = client.status === 'end' ? Promise.resolve() : once(client, 'end')
          client.disconnect()
          await ended
        }
      }
      expect(errors).toEqual([])
    },
  }
}

/** 独立完整ID集合验证分页，避免只数调用或把actual回填expected。 */
async function expectResponsibility(f: Awaited<ReturnType<typeof fixture>>, remaining: string[], moved: string[]) {
  expect((await f.source.getFailed()).map(job => job.id).sort()).toEqual([...remaining].sort())
  expect((await f.target.getJobs(['waiting'])).map(job => job.id).sort()).toEqual(moved.map(id => videoDeadLetterId(f.source, id)).sort())
}

it('startup立即扫描，每轮最多90并正确处理删除位移', async () => {
  const f = await fixture()
  let scanner: ReturnType<typeof createVideoFailureScanner> | undefined
  try {
    const ids = await f.seed(181)
    scanner = createVideoFailureScanner(f.source, f.target, { intervalMs: 60_000, onError: error => { throw error } })
    await scanner.ready
    await expectResponsibility(f, ids.slice(90), ids.slice(0, 90))
    await scanner.scan()
    await expectResponsibility(f, ids.slice(180), ids.slice(0, 180))
    await scanner.scan()
    await expectResponsibility(f, [], ids)
  } finally { try { await scanner?.close() } finally { await f.close() } }
}, 15_000)

it('91条非法旧消息不会饿死后面的合法失败，短页后循环保留责任', async () => {
  const f = await fixture()
  const diagnosed: string[] = []
  let scanner: ReturnType<typeof createVideoFailureScanner> | undefined
  try {
    const bad = await f.seed(91, true)
    const good = await f.seed(1)
    scanner = createVideoFailureScanner(f.source, f.target, { intervalMs: 60_000, onError: (error, id) => {
      expect(error).toBeInstanceOf(Error)
      if (!(error instanceof Error)) throw error
      expect(error.message).toBe('Invalid video job message')
      if (id) diagnosed.push(id)
    } })
    await scanner.ready
    await expectResponsibility(f, [...bad, ...good], [])
    await scanner.scan()
    await expectResponsibility(f, bad, good)
    expect(new Set(diagnosed)).toEqual(new Set(bad))
    await scanner.scan()
    await expectResponsibility(f, bad, good)
  } finally { try { await scanner?.close() } finally { await f.close() } }
}, 15_000)

it('真实TCP回复门证明单飞及close等待，关闭不拥有外部连接', async () => {
  const f = await fixture()
  const gate = await replyGate(f.url)
  const client = new Redis(gate.url, { maxRetriesPerRequest: 0, commandTimeout: 4000 })
  const target = new Queue('video-dlq', { prefix: f.prefix, connection: client, skipMetasUpdate: true })
  const errors: unknown[] = []
  client.on('error', error => errors.push(error))
  target.on('error', error => errors.push(error))
  let scanner: ReturnType<typeof createVideoFailureScanner> | undefined
  try {
    await target.waitUntilReady()
    const prime = await target.add('poll', { kind: 'poll', generationId: 'prime' })
    await prime.remove()
    const [id] = await f.seed(1)
    gate.hold()
    scanner = createVideoFailureScanner(f.source, target, { intervalMs: 60_000, onError: error => errors.push(error) })
    expect(scanner.scan()).toBe(scanner.ready)
    await expect.poll(gate.blocked, { timeout: 1500 }).toBe(true)
    expect((await f.target.getJob(videoDeadLetterId(f.source, id)))?.data.generationId).toBe(id)
    let closed = false
    const closing = scanner.close().then(() => { closed = true })
    expect(await f.client.ping()).toBe('PONG')
    expect(closed).toBe(false)
    gate.release()
    await closing
    expect(closed).toBe(true)
    await expect(scanner.scan()).rejects.toThrow('Video failure scanner closed')
    expect(await client.ping()).toBe('PONG')
    await expectResponsibility(f, [], [id])
    expect(errors).toEqual([])
  } finally {
    gate.release()
    try { await scanner?.close(); await target.close() } finally {
      const ended = client.status === 'end' ? Promise.resolve() : once(client, 'end')
      client.disconnect()
      await ended
      await gate.close()
      await f.close()
    }
  }
}, 10_000)

it('startup之后新失败由真实周期移交，关闭后停止后续周期', async () => {
  const f = await fixture()
  let scanner: ReturnType<typeof createVideoFailureScanner> | undefined
  try {
    scanner = createVideoFailureScanner(f.source, f.target, { intervalMs: 10, onError: error => { throw error } })
    await scanner.ready
    const ids = await f.seed(1)
    await expect.poll(async () => (await f.target.getJobs(['waiting'])).map(job => job.id), { timeout: 3000 })
      .toEqual(ids.map(id => videoDeadLetterId(f.source, id)))
    await scanner.close()
    const late = await f.seed(1)
    await new Promise(resolve => setTimeout(resolve, 40))
    await expectResponsibility(f, late, ids)
  } finally { try { await scanner?.close() } finally { await f.close() } }
})

it('实际Redis读错误保原对象/stack，修复后显式scan恢复', async () => {
  const f = await fixture()
  const key = f.source.toKey('failed')
  const errors: unknown[] = []
  let scanner: ReturnType<typeof createVideoFailureScanner> | undefined
  try {
    await f.client.set(key, 'wrong-type')
    scanner = createVideoFailureScanner(f.source, f.target, { intervalMs: 60_000, onError: error => errors.push(error) })
    const failure: unknown = await scanner.ready.catch(error => error)
    expect(failure).toBeInstanceOf(ReplyError)
    if (!(failure instanceof Error) || !(failure instanceof ReplyError)) throw new Error('Expected native reply error')
    expect(failure.message).toContain('WRONGTYPE')
    expect(failure.stack).toBeTruthy()
    expect(errors).toEqual([failure])
    await f.client.del(key)
    const ids = await f.seed(1)
    await scanner.scan()
    await expectResponsibility(f, [], ids)
  } finally { try { await scanner?.close() } finally { await f.client.del(key); await f.close() } }
})
