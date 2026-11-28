import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { Queue, QueueEvents, Worker } from 'bullmq'
import Redis, { ReplyError } from 'ioredis'
import { expect, it } from 'vitest'
import { integrationTargets } from '../../vitest.integration.config'
import { transferFailedVideoJob, videoDeadLetterId } from '../../src/server/platform/bullmq-failures'

const message = { kind: 'poll', generationId: 'same-generation' }
const durable = { attempts: 4, backoff: { type: 'video', delay: 10_000 }, removeOnComplete: false, removeOnFail: false }

/** 原生Worker真实产生failed来源，不手改状态或伪造退款环境。 */
async function fixture() {
  const client = new Redis(integrationTargets(process.env).redisUrl, { maxRetriesPerRequest: null })
  const errors: Error[] = []
  client.on('error', error => errors.push(error))
  const prefix = `transfer-${randomUUID()}`
  const source = new Queue('video', { prefix, connection: client })
  const target = new Queue('video-dlq', { prefix, connection: client })
  const events = new QueueEvents('video', { prefix, connection: client })
  const worker = new Worker('video', async () => { throw new Error('source-failed') }, { prefix, connection: client })
  worker.on('error', error => errors.push(error))
  events.on('error', error => errors.push(error))
  await Promise.all([source.waitUntilReady(), target.waitUntilReady(), events.waitUntilReady(), worker.waitUntilReady()])
  return {
    client, source, target, prefix, errors,
    async fail(data: unknown = message, jobId?: string) {
      const job = await source.add('source', data, { jobId, attempts: 1, removeOnFail: false })
      await expect(job.waitUntilFinished(events, 3000)).rejects.toThrow('source-failed')
      expect(await job.getState()).toBe('failed')
      return job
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

it('重复并发移交只生成一个确定ID目标，先持久目标再移除源', async () => {
  const f = await fixture()
  try {
    const job = await f.fail()
    await Promise.all([transferFailedVideoJob(f.source, f.target, job.id!), transferFailedVideoJob(f.source, f.target, job.id!)])
    await transferFailedVideoJob(f.source, f.target, job.id!)
    const jobs = await f.target.getJobs(['waiting'])
    expect(jobs).toHaveLength(1)
    expect(jobs[0].id).toBe(videoDeadLetterId(f.source, job.id!))
    expect(jobs[0].id).toMatch(/^dlq-[a-f0-9]{64}$/)
    expect(jobs[0].data).toEqual(message)
    expect(jobs[0].opts).toMatchObject(durable)
    expect(await f.source.getJob(job.id!)).toBeUndefined()
  } finally { await f.close() }
})

it('同generation的两个源运输身份分别保留责任', async () => {
  const f = await fixture()
  try {
    const a = await f.fail()
    const b = await f.fail()
    await transferFailedVideoJob(f.source, f.target, a.id!)
    await transferFailedVideoJob(f.source, f.target, b.id!)
    const jobs = await f.target.getJobs(['waiting'])
    expect(jobs).toHaveLength(2)
    expect(new Set(jobs.map(job => job.id)).size).toBe(2)
    expect(jobs.map(job => job.data)).toEqual([message, message])
    expect(await f.source.getFailed()).toHaveLength(0)
  } finally { await f.close() }
})

it.each(['payload', 'attempts', 'retention', 'backoff'])('已有目标%s冲突保留源与原目标', async kind => {
  const f = await fixture()
  try {
    const source = await f.fail()
    const data = kind === 'payload' ? { ...message, generationId: 'other' } : message
    const opts = { ...durable, jobId: videoDeadLetterId(f.source, source.id!),
      ...(kind === 'attempts' ? { attempts: 1 } : {}),
      ...(kind === 'retention' ? { removeOnComplete: true } : {}),
      ...(kind === 'backoff' ? { backoff: { type: 'video', delay: 1 } } : {}),
    }
    await f.target.add('poll', data, opts)
    await expect(transferFailedVideoJob(f.source, f.target, source.id!)).rejects.toThrow('Conflicting durable dead letter job')
    expect(await source.getState()).toBe('failed')
    const stored = await f.target.getJob(opts.jobId)
    expect(stored?.data).toEqual(data)
    expect(stored?.opts).toMatchObject(opts)
  } finally { await f.close() }
})

it('非法源保留failed且不产生DLQ，非failed源不获得移交资格', async () => {
  const f = await fixture()
  try {
    const bad = await f.fail({ ...message, extra: true })
    await expect(transferFailedVideoJob(f.source, f.target, bad.id!)).rejects.toThrow('Invalid video job message')
    expect(await bad.getState()).toBe('failed')
    await f.source.pause()
    const waiting = await f.source.add('poll', message)
    await expect(transferFailedVideoJob(f.source, f.target, waiting.id!)).rejects.toThrow('Source video job is not failed')
    expect(await waiting.getState()).toBe('waiting')
    expect(await f.target.getJobs(['waiting', 'failed', 'completed'])).toHaveLength(0)
  } finally { await f.close() }
})

it('实际Redis写入错误保原ReplyError且源不丢，修复后可移交', async () => {
  const f = await fixture()
  const idKey = f.target.toKey('id')
  try {
    const source = await f.fail()
    await f.client.set(idKey, 'not-an-integer')
    const failure: unknown = await transferFailedVideoJob(f.source, f.target, source.id!).catch(error => error)
    expect(failure).toBeInstanceOf(ReplyError)
    if (!(failure instanceof Error) || !(failure instanceof ReplyError)) throw new Error('Expected native Redis error')
    expect(failure.message).toMatch(/integer/)
    expect(failure.stack).toBeTruthy()
    expect(await source.getState()).toBe('failed')
    expect(await f.target.getJob(videoDeadLetterId(f.source, source.id!))).toBeUndefined()
    await f.client.del(idKey)
    await transferFailedVideoJob(f.source, f.target, source.id!)
    expect(await f.source.getJob(source.id!)).toBeUndefined()
    expect(await f.target.getJobs(['waiting'])).toHaveLength(1)
  } finally { await f.client.del(idKey); await f.close() }
})

it('原生remove锁错误发生在目标持久之后，解除故障重试不重复目标', async () => {
  const f = await fixture()
  let lock: string | undefined
  try {
    const source = await f.fail()
    lock = f.source.toKey(`${source.id}:lock`)
    // 明确注入源删除故障；不冒称活动租约/进程崩溃恢复证据。
    await f.client.set(lock, 'injected-delete-failure')
    const failure: unknown = await transferFailedVideoJob(f.source, f.target, source.id!).catch(error => error)
    expect(failure).toBeInstanceOf(Error)
    if (!(failure instanceof Error)) throw new Error('Expected native remove error')
    expect(failure.message).toContain('locked by another worker')
    expect(failure.stack).toBeTruthy()
    expect(await source.getState()).toBe('failed')
    const id = videoDeadLetterId(f.source, source.id!)
    expect((await f.target.getJob(id))?.data).toEqual(message)
    await f.client.del(lock)
    await transferFailedVideoJob(f.source, f.target, source.id!)
    expect(await f.source.getJob(source.id!)).toBeUndefined()
    expect((await f.target.getJobs(['waiting'])).map(job => job.id)).toEqual([id])
  } finally { if (lock) await f.client.del(lock); await f.close() }
})

it.each(['completed', 'failed'])('已移交目标%s保留，重现同源身份不会重新执行', async outcome => {
  const f = await fixture()
  let worker: Worker | undefined
  let events: QueueEvents | undefined
  try {
    const source = await f.fail(message, 'replayed-source')
    await transferFailedVideoJob(f.source, f.target, source.id!)
    const id = videoDeadLetterId(f.source, source.id!)
    const target = await f.target.getJob(id)
    if (!target) throw new Error('Missing target')
    let calls = 0
    events = new QueueEvents('video-dlq', { prefix: f.prefix, connection: f.client })
    await events.waitUntilReady()
    worker = new Worker('video-dlq', async () => {
      calls++
      if (outcome === 'failed') throw new Error('dlq-handler-failed')
    }, { prefix: f.prefix, connection: f.client,
      // 仅本例运输时间缩短；持久目标仍保留生产backoff10000与完整4次尝试。
      settings: { backoffStrategy: () => 1 },
    })
    worker.on('error', error => f.errors.push(error))
    if (outcome === 'failed') await expect(target.waitUntilFinished(events, 5000)).rejects.toThrow('dlq-handler-failed')
    else await target.waitUntilFinished(events, 5000)
    await worker.close()
    expect(calls).toBe(outcome === 'failed' ? 4 : 1)
    expect(await target.getState()).toBe(outcome)
    const before = await f.target.getJob(id)
    await f.fail(message, 'replayed-source')
    await transferFailedVideoJob(f.source, f.target, 'replayed-source')
    const after = await f.target.getJob(id)
    expect(await after?.getState()).toBe(outcome)
    expect(after?.attemptsMade).toBe(before?.attemptsMade)
    expect(after?.finishedOn).toBe(before?.finishedOn)
    expect(calls).toBe(outcome === 'failed' ? 4 : 1)
    expect(await f.source.getJob('replayed-source')).toBeUndefined()
  } finally {
    try { await worker?.close(); await events?.close() } finally { await f.close() }
  }
}, 10_000)
