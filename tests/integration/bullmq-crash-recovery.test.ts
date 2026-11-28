import { randomUUID } from 'node:crypto'
import { once, EventEmitter } from 'node:events'
import { fork } from 'node:child_process'
import { resolve } from 'node:path'
import { appendFile, rm } from 'node:fs/promises'
import { Queue, QueueEvents, Worker } from 'bullmq'
import Redis from 'ioredis'
import { expect, it } from 'vitest'
import { integrationTargets } from '../../vitest.integration.config'
import { compileScanner, replyGate } from './bullmq-recovery-support'
import { videoDeadLetterId } from '../../src/server/platform/bullmq-failures'
import { parseVideoJobMessage } from '../../src/server/platform/queue'

/** IPC保存历史防止漏掉快速完成；所有等待只用超时界定失败，不猜持久状态。 */
function launch(moduleUrl: string, prefix: string, gateUrl?: string) {
  const child = fork(resolve('tests/integration/fixtures/bullmq-scanner-child.ts'), [], {
    env: { ...process.env, SCANNER_MODULE: moduleUrl, QUEUE_PREFIX: prefix, ...(gateUrl ? { DLQ_GATE_URL: gateUrl } : {}) },
    silent: true,
  })
  const bus = new EventEmitter()
  const messages = new Set<string>()
  let ended = false
  child.on('message', payload => {
    if (typeof payload === 'object' && payload && 'type' in payload && typeof payload.type === 'string') {
      messages.add(payload.type)
      bus.emit('change')
    }
  })
  const exited = once(child, 'exit')
  child.once('exit', () => { ended = true; bus.emit('change') })
  return {
    child, exited,
    async wait(type: string) {
      await new Promise<void>((resolveWait, reject) => {
        const cleanup = () => { clearTimeout(timer); bus.off('change', check) }
        const check = () => {
          if (messages.has(type)) { cleanup(); resolveWait() }
          else if (ended || messages.has('error')) { cleanup(); reject(new Error('Scanner child failed')) }
        }
        const timer = setTimeout(() => { cleanup(); reject(new Error('Scanner child IPC timeout')) }, 5000)
        bus.on('change', check)
        check()
      })
    },
    async kill() { if (!ended) child.kill('SIGKILL'); return exited },
  }
}

it('DLQ实际提交后SIGKILL，另一进程恢复源移除且completed目标不重建', async () => {
  const compiled = await compileScanner()
  const url = integrationTargets(process.env).redisUrl
  const prefix = `crash-${randomUUID()}`
  const client = new Redis(url, { maxRetriesPerRequest: null })
  const source = new Queue('video', { prefix, connection: client })
  const target = new Queue('video-dlq', { prefix, connection: client })
  const sourceEvents = new QueueEvents('video', { prefix, connection: client })
  const targetEvents = new QueueEvents('video-dlq', { prefix, connection: client })
  const gate = await replyGate(url)
  const errors: Error[] = []
  const onError = (error: Error) => errors.push(error)
  client.on('error', onError)
  source.on('error', onError)
  target.on('error', onError)
  sourceEvents.on('error', onError)
  targetEvents.on('error', onError)
  const worker = new Worker('video', async () => { throw new Error('source-failed') }, { prefix, connection: client })
  worker.on('error', onError)
  let consumer: Worker | undefined
  let first: ReturnType<typeof launch> | undefined
  let second: ReturnType<typeof launch> | undefined
  const countKey = `${prefix}:executed`
  try {
    await Promise.all([source.waitUntilReady(), target.waitUntilReady(), sourceEvents.waitUntilReady(), targetEvents.waitUntilReady()])
    const data = { kind: 'poll', generationId: 'crashed-generation' }
    const sourceJob = await source.add('poll', data, { attempts: 1, removeOnFail: false })
    await expect(sourceJob.waitUntilFinished(sourceEvents, 3000)).rejects.toThrow('source-failed')
    await worker.close()
    const prime = await target.add('prime', data)
    await prime.remove()
    first = launch(compiled.moduleUrl, prefix, gate.url)
    await first.wait('ready')
    gate.hold()
    first.child.send('start')
    await expect.poll(gate.blocked, { timeout: 3000 }).toBe(true)
    const id = videoDeadLetterId(source, sourceJob.id!)
    const committed = await target.getJob(id)
    expect(committed?.data).toEqual(data)
    expect(committed?.opts).toMatchObject({ attempts: 4, backoff: { type: 'video', delay: 10000 }, removeOnComplete: false, removeOnFail: false })
    expect(await sourceJob.getState()).toBe('failed')
    expect(first.child.pid).toBeGreaterThan(0)
    const firstExit = await first.kill()
    expect(firstExit).toEqual([null, 'SIGKILL'])
    await appendFile('.tmp/static-frontend-vps-api/S46.1.4/crash-evidence.jsonl', JSON.stringify({
      phase: 'killed-after-commit', prefix, pid: first.child.pid, exit: firstExit, sourceId: sourceJob.id,
      sourceState: await sourceJob.getState(), targetId: committed?.id, data: committed?.data, opts: committed?.opts,
    }) + '\n')
    gate.release()
    expect(await sourceJob.getState()).toBe('failed')
    expect((await target.getJob(id))?.data).toEqual(data)
    consumer = new Worker('video-dlq', async job => {
      expect(parseVideoJobMessage(job.data)).toEqual(data)
      await client.incr(countKey)
    }, { prefix, connection: client })
    consumer.on('error', onError)
    if (!committed) throw new Error('Missing committed target')
    await committed.waitUntilFinished(targetEvents, 3000)
    await consumer.close()
    const completed = await target.getJob(id)
    expect(await completed?.getState()).toBe('completed')
    expect(completed?.attemptsMade).toBe(1)
    second = launch(compiled.moduleUrl, prefix)
    await second.wait('ready')
    expect(second.child.pid).not.toBe(first.child.pid)
    second.child.send('start')
    await second.wait('scanned')
    expect(await source.getJob(sourceJob.id!)).toBeUndefined()
    const jobs = await target.getJobs(['waiting', 'active', 'delayed', 'failed', 'completed'])
    expect(jobs.map(job => job.id)).toEqual([id])
    expect(jobs[0].data).toEqual(data)
    expect(jobs[0].finishedOn).toBe(completed?.finishedOn)
    expect(jobs[0].attemptsMade).toBe(1)
    expect(await jobs[0].getState()).toBe('completed')
    expect(await client.get(countKey)).toBe('1')
    second.child.send('stop')
    await second.wait('closed')
    const secondExit = await second.exited
    expect(secondExit).toEqual([0, null])
    await appendFile('.tmp/static-frontend-vps-api/S46.1.4/crash-evidence.jsonl', JSON.stringify({
      phase: 'recovered', prefix, pid: second.child.pid, exit: secondExit, sourceExists: !!await source.getJob(sourceJob.id!),
      targetId: jobs[0].id, state: await jobs[0].getState(), attemptsMade: jobs[0].attemptsMade,
      finishedOn: jobs[0].finishedOn, count: await client.get(countKey),
    }) + '\n')
    expect(errors).toEqual([])
  } finally {
    gate.release()
    const cleanup: PromiseSettledResult<unknown>[] = []
    cleanup.push(...await Promise.allSettled([first?.kill(), second?.kill()]))
    cleanup.push(...await Promise.allSettled([consumer?.close(), worker.close()]))
    cleanup.push(...await Promise.allSettled([sourceEvents.close(), targetEvents.close()]))
    cleanup.push(...await Promise.allSettled([source.obliterate({ force: true }), target.obliterate({ force: true }), client.del(countKey)]))
    cleanup.push(...await Promise.allSettled([source.close(), target.close()]))
    const ended = client.status === 'end' ? Promise.resolve() : once(client, 'end')
    client.disconnect()
    cleanup.push(...await Promise.allSettled([ended, gate.close(), rm(compiled.directory, { recursive: true, force: true })]))
    expect(cleanup.filter(result => result.status === 'rejected')).toEqual([])
  }
}, 20000)
