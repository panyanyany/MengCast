import { afterEach, expect, it, vi } from 'vitest'
import { openNativeTaskHost } from '../../src/runtime/native-task-host'
import type { NativeConfiguration } from '../../src/runtime/native-config'

const f = vi.hoisted(() => ({
  disconnect: vi.fn(), close: vi.fn(async () => {}), resourceClose: vi.fn(async () => {}),
  ready: undefined as undefined | (() => void),
  consumerOptions: {} as { commandTimeout?: number },
  blockingOptions: [] as { commandTimeout?: number }[],
  run: vi.fn(async () => {}),
}))
vi.mock('ioredis', () => ({ default: class {
  status = 'ready'
  constructor(_url: string, public options: { commandTimeout?: number }) { f.consumerOptions = options }
  connect = async () => {}
  disconnect = f.disconnect
  on() {}
} }))
vi.mock('bullmq', () => ({ Queue: class {
  on() {}
  close = f.close
  waitUntilReady = async () => { f.ready?.() }
} }))
vi.mock('../../src/runtime/native-resources', () => ({
  openNativeResources: async () => ({ close: f.resourceClose }), nativeQueueOptions: () => ({ queueName: 'test', prefix: 'test' }),
}))
vi.mock('../../src/server/platform/native-notifications', () => ({ createNativeNotifications: () => ({}) }))
vi.mock('../../src/server/platform/postgres-video-job-handlers', () => ({ createPostgresVideoJobHandlers: () => ({}) }))
vi.mock('../../src/server/platform/bullmq-worker', () => ({ createBullMqWorker: () => {
  const options = { commandTimeout: 3000 }; f.blockingOptions.push(options)
  return { on() {}, close: f.close, run: f.run, waitUntilReady: async () => ({ options }) }
} }))
vi.mock('../../src/server/platform/bullmq-dead-letter', () => ({ createBullMqDeadLetterWorker: () => {
  const options = { commandTimeout: 3000 }; f.blockingOptions.push(options)
  return { on() {}, close: f.close, run: f.run, waitUntilReady: async () => ({ options }) }
} }))
vi.mock('../../src/server/platform/bullmq-failure-scanner', () => ({
  createVideoFailureScanner: () => ({ ready: Promise.resolve(), close: async () => {} }),
}))
vi.mock('../../src/server/platform/native-services', () => ({ createNativeServices: () => ({}) }))
vi.mock('../../src/server/platform/postgres-scheduled-maintenance', () => ({
  createPostgresScheduledMaintenance: () => ({ run: async () => {} }),
}))
afterEach(() => { vi.clearAllMocks(); f.ready = undefined; f.blockingOptions = []; f.run.mockReset() })

it('Redis 已连接但队列尚未就绪时取消启动，释放资源并保留取消原因', async () => {
  const controller = new AbortController(), reason = new Error('startup cancelled')
  let reached!: () => void
  const ready = new Promise<void>(resolve => { reached = resolve })
  f.ready = reached
  // 只提供取消前实际读取的配置，避免测试虚构完整生产配置。
  const configuration = { redisUrl: 'redis://fixture.invalid', project: 'test', notifications: {}, public: { apiUrl: 'https://api.invalid' }, session: { secret: 'fixture' }, video: {} } as unknown as NativeConfiguration
  const task = openNativeTaskHost(configuration, { signal: controller.signal,
    dump: { connection: {} as never, schema: 'test' }, maintenanceIntervalMs: 100, failureScanIntervalMs: 100, onError: vi.fn() })
  const failure = expect(task).rejects.toBe(reason)
  await ready
  controller.abort(reason)
  await failure
  expect(f.disconnect).toHaveBeenCalledOnce()
  expect(f.close).toHaveBeenCalledTimes(4)
  expect(f.resourceClose).toHaveBeenCalledOnce()
})


it('启动命令有期限，正常消费开始前移除主连接及两个阻塞副本的短期限', async () => {
  f.ready = () => { expect(f.consumerOptions).toMatchObject({ commandTimeout: 3000, lazyConnect: false }) }
  const observed: (number | undefined)[][] = []
  f.run.mockImplementation(async () => {
    // 错误示范：只清主连接会使BullMQ副本继续中断正常阻塞等待。
    observed.push([f.consumerOptions, ...f.blockingOptions].map(options => options.commandTimeout))
  })
  const configuration = { redisUrl: 'redis://fixture.invalid', project: 'test', notifications: {},
    public: { apiUrl: 'https://api.invalid' }, session: { secret: 'fixture' }, video: {} } as unknown as NativeConfiguration
  const host = await openNativeTaskHost(configuration, {
    dump: { connection: {} as never, schema: 'test' }, maintenanceIntervalMs: 100, failureScanIntervalMs: 100, onError: vi.fn(),
  })
  try {
    expect(f.blockingOptions).toHaveLength(2); expect(f.run).toHaveBeenCalledTimes(2)
    expect(observed).toEqual([[undefined, undefined, undefined], [undefined, undefined, undefined]])
  }
  finally { await host.close() }
})
