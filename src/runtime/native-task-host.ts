import { createNativeOutputProcessing } from '../server/platform/native-output-processing'
import Redis from 'ioredis'
import { Queue } from 'bullmq'
import type { NativeConfiguration } from './native-config'
import { nativeQueueOptions, openNativeResources } from './native-resources'
import { createNativeServices } from '../server/platform/native-services'
import { createNativeNotifications } from '../server/platform/native-notifications'
import { createPostgresVideoJobHandlers } from '../server/platform/postgres-video-job-handlers'
import { dispatchVideoJob } from '../server/platform/queue'
import { createBullMqWorker } from '../server/platform/bullmq-worker'
import { createBullMqDeadLetterWorker } from '../server/platform/bullmq-dead-letter'
import { createVideoFailureScanner } from '../server/platform/bullmq-failure-scanner'
import { createPostgresScheduledMaintenance } from '../server/platform/postgres-scheduled-maintenance'
import type { PostgresDumpConnection } from '../server/platform/postgres-dump'

/** 实际任务资源拥有者；业务错误可观察后重试，Pool idle错误才进入fatal排空链。 */
export async function openNativeTaskHost(configuration: Readonly<NativeConfiguration>, input: {
  signal?: AbortSignal
  dump: { connection: PostgresDumpConnection; schema: string }
  maintenanceIntervalMs: number; failureScanIntervalMs: number
  onError(error: unknown): void
}) {
  for (const value of [input.maintenanceIntervalMs, input.failureScanIntervalMs])
    if (!Number.isSafeInteger(value) || value < 1 || value > 86_400_000) throw new Error('Invalid task interval')
  let resources: Awaited<ReturnType<typeof openNativeResources>> | undefined, consumer: Redis | undefined
  let source: Queue | undefined, target: Queue | undefined
  let worker: ReturnType<typeof createBullMqWorker> | undefined, deadLetter: ReturnType<typeof createBullMqWorker> | undefined
  let scanner: ReturnType<typeof createVideoFailureScanner> | undefined
  let maintenance: ReturnType<typeof createPostgresScheduledMaintenance> | undefined
  let active: Promise<void> | undefined, timer: ReturnType<typeof setTimeout> | undefined
  let closing: Promise<void> | undefined, stopped = false, starting = true
  const startupReadiness: Promise<unknown>[] = []
  const state: { firstFatal?: unknown } = {}
  let resolveFatal!: (value: { error: unknown; cleanupError?: unknown }) => void
  let markDraining!: () => void
  const draining = new Promise<void>(resolve => { markDraining = resolve })
  const fatal = new Promise<{ error: unknown; cleanupError?: unknown }>(resolve => { resolveFatal = resolve })
  /** 手工与定时同一个Promise；完成后才计下轮间隔，错误不伪装成成功。 */
  function runMaintenance(): Promise<void> {
    if (stopped) return Promise.reject(new Error('Native task host closed'))
    if (active) return active
    if (!maintenance) return Promise.reject(new Error('Native task maintenance not ready'))
    if (timer) clearTimeout(timer)
    active = maintenance.run(Date.now()).finally(() => {
      active = undefined
      if (!stopped) timer = setTimeout(() => { void runMaintenance().catch(input.onError) }, input.maintenanceIntervalMs)
    })
    return active
  }
  const close = () => {
    if (!closing) closing = (async () => {
      markDraining()
      stopped = true; if (timer) clearTimeout(timer)
      const errors: unknown[] = []
      // 启动命令有3秒期限；先观察初始化拒绝，避免关闭SDK时留下未处理拒绝。
      if (starting) await Promise.allSettled(startupReadiness)
      /** 每组全部settle后才释放后继依赖；一个清理失败不能跳过其它资源。 */
      async function settle(tasks: (() => unknown)[]) {
        for (const result of await Promise.allSettled(tasks.map(task => Promise.resolve().then(task))))
          if (result.status === 'rejected') errors.push(result.reason)
      }
      // 立即停止两个Worker取新活；在途handler和维护仍拥有producer/PG/S3。
      await settle([() => worker?.close(starting), () => deadLetter?.close(starting), () => scanner?.close(), () => active])
      await settle([() => source?.close(), () => target?.close()])
      // 所有在途命令已经settle；disconnect不会丢业务写入，也不等待断网Redis的无限重连。
      consumer?.disconnect()
      await settle([() => resources?.close()])
      if (errors.length === 1) throw errors[0]
      if (errors.length) throw new AggregateError(errors, 'Native task host close failed')
    })()
    return closing
  }
  const assertHealthy = () => { if (state.firstFatal !== undefined) throw state.firstFatal }
  const onPoolError = (error: unknown) => {
    if (state.firstFatal !== undefined) return
    state.firstFatal = error
    if (!starting) void close().then(() => resolveFatal({ error }), cleanupError => resolveFatal({ error, cleanupError }))
  }
  // 监听覆盖全部就绪等待。错误示范：connect 后移除监听，会让后续 ready 无限重连。
  const abortStartup = () => {
    // 初始化由命令期限结束；扫描阶段初始化已完成，可直接取消主连接上的在途命令。
    // 错误示范：逐条等90个扫描命令各自超时，会放大整个启动取消的等待。
    if (consumer && (scanner || consumer.status !== 'ready')) consumer.disconnect()
  }
  input.signal?.addEventListener('abort', abortStartup, { once: true })
  /** SDK 的 ready 不保证在断连时拒绝；取消只结束等待，catch 仍必须等待资源清理。 */
  async function startupWait<T>(pending: Promise<T>): Promise<T> {
    const signal = input.signal
    if (!signal) return pending
    let abort!: () => void
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
    try { return await Promise.race([pending, cancelled]) }
    finally { signal.removeEventListener('abort', abort) }
  }
  try {
    input.signal?.throwIfAborted()
    resources = await openNativeResources(configuration, { onPoolError, signal: input.signal }); assertHealthy()
    consumer = new Redis(configuration.redisUrl, { lazyConnect: true, connectTimeout: 1000, maxRetriesPerRequest: null, commandTimeout: 3000,
      // duplicate 继承同一策略；取消启动后不再无限重连，运行期仍沿 SDK 默认退避。
      retryStrategy: times => input.signal?.aborted && starting ? null : Math.min(times * 50, 2000),
    })
    consumer.on('error', input.onError)
    await startupWait(consumer.connect())
    // 副本由ioredis立即建立连接并观察connect拒绝，避免SDK关闭lazy副本时留下拒绝。
    consumer.options.lazyConnect = false
    input.signal?.throwIfAborted()
    const options = nativeQueueOptions(configuration.project)
    source = new Queue(options.queueName, { prefix: options.prefix, connection: consumer })
    target = new Queue('video-dlq', { prefix: options.prefix, connection: consumer })
    source.on('error', input.onError); target.on('error', input.onError)
    const notifications = createNativeNotifications(resources.pool, configuration.notifications)
    const handlers = createPostgresVideoJobHandlers({ ...resources,
      prepareOutput: createNativeOutputProcessing(resources.storage, resources.outputStorage, { ...configuration.moderation, ...configuration.outputModeration }, configuration.public.siteUrl),
      config: { SITE_URL: configuration.public.apiUrl, SESSION_SECRET: configuration.session.secret }, video: configuration.video,
      notifications, reportUnknown: (generationId, provider) => console.error('provider submission outcome unknown', { generationId, provider }) })
    worker = createBullMqWorker(consumer, { ...options, autorun: false, process: message => dispatchVideoJob(message, handlers), onError: input.onError })
    deadLetter = createBullMqDeadLetterWorker(consumer, { ...options, queueName: 'video-dlq', autorun: false, pool: resources.pool,
      notification: notifications, restoreSubmission: handlers.restoreSubmission, onError: input.onError })
    // 普通任务和死信共用队列失败出口与既有重试策略。

    // duplicate继承启动命令期限；保留客户端以便消费前清除短期限。
    const workerReady = worker.waitUntilReady(), deadLetterReady = deadLetter.waitUntilReady()
    startupReadiness.push(source.waitUntilReady(), target.waitUntilReady(), workerReady, deadLetterReady)
    await startupWait(Promise.all(startupReadiness))
    scanner = createVideoFailureScanner(source, target, { intervalMs: input.failureScanIntervalMs, onError: input.onError })
    await startupWait(scanner.ready); assertHealthy()
    const services = createNativeServices({ database: resources.pool, redis: resources.redis }, configuration)
    maintenance = createPostgresScheduledMaintenance(resources, services, { ...configuration.notifications,
      project: configuration.project, video: configuration.video, dump: input.dump })
    input.signal?.throwIfAborted()
    // 错误示范：构造时自动消费，会让尚未就绪的启动取消必须处理在途业务。
    // 错误示范：把启动commandTimeout留给阻塞消费者，会中断正常等待任务。
    const blockingClients = await Promise.all([workerReady, deadLetterReady])
    for (const client of [consumer, ...blockingClients]) delete client.options.commandTimeout
    starting = false
    void worker.run().catch(input.onError)
    void deadLetter.run().catch(input.onError)
    const maintenanceReady = runMaintenance(); void maintenanceReady.catch(input.onError)
    return { close, fatal, draining, runMaintenance, maintenanceReady }
  } catch (error) {
    try { await close() } catch (cleanupError) { console.error('Native task startup cleanup failed', cleanupError) }
    throw error
  } finally { input.signal?.removeEventListener('abort', abortStartup) }
}
