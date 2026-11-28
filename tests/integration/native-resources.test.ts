import { Pool } from 'pg'
import { Queue } from 'bullmq'
import { S3Client } from '@aws-sdk/client-s3'
import { afterEach,expect,it,vi } from 'vitest'
import { openNativeResources,nativeQueueOptions } from '../../src/runtime/native-resources'
import { resourcesFixture } from './native-resources-fixture'

afterEach(() => vi.restoreAllMocks())
/** 只以实际PG可见性和本fixture socket关闭证明释放，不用close spy。 */
async function expectReleased(f: Awaited<ReturnType<typeof resourcesFixture>>) {
  await vi.waitFor(async () => {
    expect(await f.pids()).toEqual([])
    expect(f.redisSockets.size).toBe(0); expect(f.httpSockets.size).toBe(0)
  })
}
it('真实三依赖读探针与运输共享命名；只入队不启动consumer，资源close等待实际PID/socket消失且幂等',async () => {
  const f = await resourcesFixture()
  let resources: Awaited<ReturnType<typeof openNativeResources>> | undefined
  try {
    resources = await openNativeResources(f.configuration)
    expect(await f.pids()).toHaveLength(1)
    expect(f.requests).toHaveLength(1)
    expect(f.requests[0].pathname).toBe('/fixture-bucket/')
    expect(f.requests[0].searchParams.get('list-type')).toBe('2')
    expect(f.requests[0].searchParams.get('max-keys')).toBe('90')
    expect(f.requests[0].searchParams.get('prefix')).toBe('uploads/')
    expect(f.requests[0].searchParams.has('continuation-token')).toBe(false)
    expect((await resources.pool.query('SELECT 2 AS n')).rows).toEqual([{ n: 2 }])
    expect(await resources.redis.run(client => client.ping())).toBe('PONG')
    const current = resources
    await current.queue.enqueue({ kind: 'submit',generationId: 'isolated-generation' })
    await current.redis.run(async client => {
      const queue = new Queue('video',{ connection: client,...nativeQueueOptions(f.configuration.project) })
      try {
        const jobs = await queue.getJobs(['wait'])
        expect(jobs).toHaveLength(1); expect(jobs[0].data).toEqual({ kind: 'submit',generationId: 'isolated-generation' })
        expect(jobs[0].opts).toMatchObject({ attempts: 11,backoff: { type: 'video',delay: 10000 },removeOnFail: false })
        expect(await queue.getWorkers()).toEqual([])
        // 只清随机prefix下的本例队列，不使用FLUSH或共享队列。
        await queue.obliterate({ force: true })
      } finally { await queue.close() }
    })
    const first = current.close(), second = current.close()
    expect(second).toBe(first); await first
    await expectReleased(f)
    await expect(current.pool.query('SELECT 1')).rejects.toThrow()
    await expect(current.redis.run(client => client.ping())).rejects.toThrow()
    await expect(current.queue.enqueue({ kind: 'submit',generationId: 'after-close' })).rejects.toThrow()
  } finally { try { await resources?.close() } finally { await f.close() } }
},15000)
it('真实PG拒绝后仍等待已到达的SDK探针；两个真实失败settle才清理，保原driver对象与stack',async () => {
  const f = await resourcesFixture()
  f.mode('hold-failure')
  const database = new URL(f.configuration.databaseUrl); database.pathname = `/missing_${f.configuration.project}`
  const original = Pool.prototype.query
  let driver: unknown, stack: string | undefined
  // 透明记录真实driver拒绝；不返回fake错误，也不改变探针SQL或结果。
  vi.spyOn(Pool.prototype,'query').mockImplementation(function (this: Pool,...args: Parameters<typeof original>) {
    return Promise.resolve(Reflect.apply(original,this,args)).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === '3D000') {
        driver = error; stack = error.stack
      }
      throw error
    })
  })
  let settled = false
  const task = openNativeResources({ ...f.configuration,databaseUrl: database.toString() })
  const result = task.then(value => ({ value,error: undefined }),error => ({ value: undefined,error }))
  void result.then(() => { settled = true })
  try {
    await vi.waitFor(() => { expect(driver).toBeInstanceOf(Error); expect(f.requests).toHaveLength(1) })
    await vi.waitFor(() => expect(f.redisSockets.size).toBeGreaterThan(0))
    expect(settled).toBe(false)
    expect(f.httpSockets.size).toBeGreaterThan(0)
    f.release.resolve()
    const outcome = await result
    expect(outcome.value).toBeUndefined(); expect(outcome.error).toBe(driver)
    expect(outcome.error).toMatchObject({ code: '3D000',stack })
    expect(f.requests).toHaveLength(1)
    await expectReleased(f)
  } finally { f.release.resolve(); const outcome = await result; try { await outcome.value?.close() } finally { await f.close() } }
},15000)
it('SDK真实三秒请求超时且maxAttempts1，失败后清理已成功PG/Redis和持有HTTPsocket',async () => {
  const f = await resourcesFixture()
  f.mode('timeout')
  const originalSend = S3Client.prototype.send
  let sdkError: unknown, sdkStack: string | undefined
  vi.spyOn(S3Client.prototype,'send').mockImplementation(function (this: S3Client,...args: Parameters<typeof originalSend>) {
    return Reflect.apply(originalSend,this,args).catch((error: unknown) => {
      sdkError = error; sdkStack = error instanceof Error ? error.stack : undefined; throw error
    })
  })
  const task = openNativeResources(f.configuration)
  // 立即接住拒绝，观察实际请求门；不用sleep认定启动成功或关闭完成。
  const result = task.then(value => ({ value,error: undefined }),error => ({ value: undefined,error }))
  try {
    await vi.waitFor(() => expect(f.requests).toHaveLength(1))
    await vi.waitFor(async () => expect(await f.pids()).toHaveLength(1))
    expect(f.redisSockets.size).toBeGreaterThan(0); expect(f.httpSockets.size).toBeGreaterThan(0)
    const outcome = await result
    expect(outcome.value).toBeUndefined(); expect(outcome.error).toBeInstanceOf(Error)
    expect(outcome.error).toBe(sdkError)
    expect(outcome.error).toMatchObject({ name: 'TimeoutError',stack: sdkStack })
    if (!(outcome.error instanceof Error)) throw new Error('Missing actual SDK timeout')
    expect(outcome.error.stack).toContain('Error')
    expect(f.requests).toHaveLength(1)
    await expectReleased(f)
  } finally { const outcome = await result; try { await outcome.value?.close() } finally { await f.close() } }
},15000)
