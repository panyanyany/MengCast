import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFile, rm } from 'node:fs/promises'
import { Queue, QueueEvents } from 'bullmq'
import Redis from 'ioredis'
import { expect, it } from 'vitest'
import { integrationTargets } from '../../vitest.integration.config'
import { compileWorker, launchWorker } from './bullmq-worker-process-support'

it('真实active持锁进程SIGKILL后新PID按默认lease stalled重领并完成', async () => {
  const compiled = await compileWorker()
  const prefix = `lease-${randomUUID()}`
  const client = new Redis(integrationTargets(process.env).redisUrl, { maxRetriesPerRequest: null })
  const queue = new Queue('video', { prefix, connection: client })
  const events = new QueueEvents('video', { prefix, connection: client })
  const errors: Error[] = []
  client.on('error', error => errors.push(error))
  queue.on('error', error => errors.push(error))
  events.on('error', error => errors.push(error))
  const stalledIds: string[] = []
  const completedIds: string[] = []
  events.on('stalled', ({ jobId }) => stalledIds.push(jobId))
  events.on('completed', ({ jobId }) => completedIds.push(jobId))
  let first: ReturnType<typeof launchWorker> | undefined
  let second: ReturnType<typeof launchWorker> | undefined
  const pidsKey = `${prefix}:pids`
  const defaults = { type: 'started', lockDuration: 30000, stalledInterval: 30000, maxStalledCount: 1 }
  try {
    await Promise.all([queue.waitUntilReady(), events.waitUntilReady()])
    first = launchWorker(compiled.moduleUrl, prefix, 'hold')
    await first.wait('ready')
    first.child.send('start')
    expect(await first.wait('started')).toEqual(defaults)
    const data = { kind: 'poll', generationId: 'lease-generation' }
    const job = await queue.add('poll', data, { attempts: 11,
      backoff: { type: 'video', delay: 10000 }, removeOnComplete: false, removeOnFail: false })
    expect(await first.wait('active')).toEqual({ type: 'active', pid: first.child.pid, message: data })
    expect(await job.getState()).toBe('active')
    const lockKey = `${queue.toKey(job.id!)}:lock`
    expect(await client.get(lockKey)).toBeTruthy()
    const pttl = await client.pttl(lockKey)
    expect(pttl).toBeGreaterThan(0)
    expect(await client.lrange(pidsKey, 0, -1)).toEqual([String(first.child.pid)])
    const firstExit = await first.kill()
    expect(firstExit).toEqual([null, 'SIGKILL'])
    await appendFile('.tmp/static-frontend-vps-api/S46.1.6/lease-evidence.jsonl', JSON.stringify({
      phase: 'active-killed', pid: first.child.pid, exit: firstExit, id: job.id, pttl,
      state: await job.getState(), data: job.data, opts: job.opts,
    }) + '\n')
    second = launchWorker(compiled.moduleUrl, prefix, 'complete')
    await second.wait('ready')
    expect(second.child.pid).not.toBe(first.child.pid)
    second.child.send('start')
    expect(await second.wait('started')).toEqual(defaults)
    expect(await second.wait('stalled')).toEqual({ type: 'stalled', id: job.id })
    expect(await second.wait('active')).toEqual({ type: 'active', pid: second.child.pid, message: data })
    expect(await second.wait('completed')).toEqual({ type: 'completed', id: job.id })
    await expect.poll(() => stalledIds, { timeout: 3000 }).toEqual([job.id])
    await expect.poll(() => completedIds, { timeout: 3000 }).toEqual([job.id])
    const completed = await queue.getJob(job.id!)
    if (!completed) throw new Error('Missing recovered job')
    expect(await completed.getState()).toBe('completed')
    expect(completed.data).toEqual(data)
    expect(completed.opts).toEqual(job.opts)
    expect(completed.stalledCounter).toBe(1)
    expect(completed.attemptsMade).toBe(1)
    expect(await client.get(lockKey)).toBeNull()
    expect(await client.lrange(pidsKey, 0, -1)).toEqual([String(first.child.pid), String(second.child.pid)])
    expect((await queue.getJobs(['waiting', 'active', 'delayed', 'failed', 'completed'])).map(value => value.id)).toEqual([job.id])
    expect(await queue.getFailed()).toEqual([])
    second.child.send('stop')
    await second.wait('closed')
    const secondExit = await second.exited
    expect(secondExit).toEqual([0, null])
    await appendFile('.tmp/static-frontend-vps-api/S46.1.6/lease-evidence.jsonl', JSON.stringify({
      phase: 'recovered', pid: second.child.pid, exit: secondExit, id: completed.id,
      stalledIds, completedIds, state: await completed.getState(), stalledCounter: completed.stalledCounter,
      attemptsMade: completed.attemptsMade, pids: await client.lrange(pidsKey, 0, -1),
    }) + '\n')
    expect(errors).toEqual([])
  } finally {
    // 先收尽所有真实进程，再清理本例队列；各阶段即使失败仍继续回收资源。
    const cleanup: PromiseSettledResult<unknown>[] = []
    cleanup.push(...await Promise.allSettled([first?.kill(), second?.kill()]))
    cleanup.push(...await Promise.allSettled([events.close()]))
    cleanup.push(...await Promise.allSettled([queue.obliterate({ force: true }), client.del(pidsKey)]))
    cleanup.push(...await Promise.allSettled([queue.close()]))
    const ended = client.status === 'end' ? Promise.resolve() : once(client, 'end')
    client.disconnect()
    cleanup.push(...await Promise.allSettled([ended, rm(compiled.directory, { recursive: true, force: true })]))
    expect(cleanup.filter(result => result.status === 'rejected')).toEqual([])
  }
}, 150000)
