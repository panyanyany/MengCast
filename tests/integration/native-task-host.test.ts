import { Queue } from 'bullmq'
import type { PoolClient } from 'pg'
import { expect, it, vi } from 'vitest'
import { openNativeTaskHost } from '../../src/runtime/native-task-host'
import { taskHostFixture } from './native-task-host-fixture'

it('真实consumer处理PG阻塞submit，close立即停取新活且在途仍可补poll，重复close同Promise', async () => {
  const f = await taskHostFixture()
  let host: Awaited<ReturnType<typeof openNativeTaskHost>> | undefined, lock: PoolClient | undefined
  try {
    host = await openNativeTaskHost(f.configuration, f.input); await host.maintenanceReady
    expect([...f.s3.objects.keys()].some(key => key.startsWith('backups/postgres/'))).toBe(true)
    lock = await f.h.pool!.connect(); await lock.query('BEGIN'); await lock.query("SELECT id FROM users WHERE id='owner' FOR UPDATE")
    const job = await f.queue.add('submit', { kind: 'submit', generationId: 'generation' })
    await vi.waitFor(async () => {
      const blocked = await f.h.pool!.query(`SELECT pid FROM pg_stat_activity WHERE application_name=$1 AND cardinality(pg_blocking_pids(pid))>0`, [f.configuration.project])
      expect(blocked.rows.length).toBeGreaterThan(0)
    })
    let settled = false
    const closing = host.close(); expect(host.close()).toBe(closing); void closing.then(() => { settled = true })
    expect(settled).toBe(false)
    const late = await f.queue.add('submit', { kind: 'submit', generationId: 'other-generation' })
    expect(await late.getState()).toBe('waiting')
    await lock.query('COMMIT'); lock.release(); lock = undefined
    await closing
    expect(await job.getState()).toBe('completed')
    expect(await late.getState()).toBe('waiting')
    expect(await f.h.database.first("SELECT status,attempts,provider_request_id FROM generations WHERE id='generation'"))
      .toEqual({ status: 'processing', attempts: 1, provider_request_id: 'mock_generation' })
    const polls = (await f.queue.getJobs(['delayed', 'wait'])).filter(job => job.data.kind === 'poll')
    expect(polls).toHaveLength(1); expect(polls[0].opts.delay).toBe(2000)
    expect(await f.resources.pids()).toEqual([]); expect(f.errors).toEqual([])
  } finally {
    try { if (lock) { await lock.query('ROLLBACK'); lock.release() } }
    finally { try { await host?.close() } finally { await f.close() } }
  }
}, 20000)

it('实际维护被PG门阻塞时所有手工调用同Promise，close等待维护而不提前释放连接', async () => {
  const f = await taskHostFixture()
  let host: Awaited<ReturnType<typeof openNativeTaskHost>> | undefined, lock: PoolClient | undefined
  try {
    lock = await f.h.pool!.connect(); await lock.query('BEGIN'); await lock.query('LOCK TABLE email_outbox IN ACCESS EXCLUSIVE MODE')
    host = await openNativeTaskHost(f.configuration, f.input)
    expect(host.runMaintenance()).toBe(host.maintenanceReady); expect(host.runMaintenance()).toBe(host.maintenanceReady)
    await vi.waitFor(async () => {
      expect((await f.h.pool!.query('SELECT pid FROM pg_stat_activity WHERE application_name=$1 AND cardinality(pg_blocking_pids(pid))>0', [f.configuration.project])).rows.length).toBeGreaterThan(0)
    })
    let settled = false; const closing = host.close(); void closing.then(() => { settled = true }); expect(settled).toBe(false)
    await lock.query('COMMIT'); lock.release(); lock = undefined
    await closing; expect(await f.resources.pids()).toEqual([]); expect(f.errors).toEqual([])
  } finally {
    try { if (lock) { await lock.query('ROLLBACK'); lock.release() } }
    finally { try { await host?.close() } finally { await f.close() } }
  }
}, 20000)

it('实际idle PG终止触fatal自动排空并保driver原stack', async () => {
  const f = await taskHostFixture()
  let host: Awaited<ReturnType<typeof openNativeTaskHost>> | undefined
  try {
    host = await openNativeTaskHost(f.configuration, f.input); await host.maintenanceReady
    const pids = await f.resources.pids(); expect(pids.length).toBeGreaterThan(0)
    await f.h.pool!.query('SELECT pg_terminate_backend($1)', [pids[0]])
    const failure = await host.fatal
    expect(failure.error).toMatchObject({ code: '57P01' }); expect(failure.error).toBeInstanceOf(Error)
    expect((failure.error as Error).stack).toBeTruthy(); expect(failure.cleanupError).toBeUndefined()
    expect(await f.resources.pids()).toEqual([])
  } finally { try { await host?.close() } finally { await f.close() } }
}, 15000)

it('startup真实SDK探针失败不启动消费者，释放已打开的PG资源', async () => {
  const f = await taskHostFixture()
  try {
    f.s3.failMethod('GET')
    await expect(openNativeTaskHost(f.configuration, f.input)).rejects.toMatchObject({ $metadata: { httpStatusCode: 503 } })
    expect(await f.resources.pids()).toEqual([])
    expect(await f.queue.getActiveCount()).toBe(0)
  } finally { await f.close() }
})

it('定时维护真实SQL错误可观察，修复后下一周期继续清理，不把失败当成功', async () => {
  const f = await taskHostFixture()
  let host: Awaited<ReturnType<typeof openNativeTaskHost>> | undefined, renamed = false
  try {
    host = await openNativeTaskHost(f.configuration, { ...f.input, maintenanceIntervalMs: 30 }); await host.maintenanceReady
    await f.h.database.execute('ALTER TABLE email_outbox RENAME TO missing_task_outbox'); renamed = true
    await vi.waitFor(() => { expect(f.errors.length).toBeGreaterThan(0) }, { timeout: 5000 })
    const failure = f.errors[0]
    const causes = failure instanceof AggregateError ? failure.errors : [failure]
    expect(causes.some(error => error && typeof error === 'object' && 'code' in error && error.code === '42P01')).toBe(true)
    await f.h.database.execute('ALTER TABLE missing_task_outbox RENAME TO email_outbox'); renamed = false
    await f.h.database.execute("INSERT INTO sessions(id,user_id,created_at,expires_at) VALUES ('task-expired','owner','2000','2001')")
    await vi.waitFor(async () => {
      expect(await f.h.database.first("SELECT id FROM sessions WHERE id='task-expired'")).toBeNull()
    }, { timeout: 5000 })
  } finally {
    try { if (renamed) await f.h.database.execute('ALTER TABLE missing_task_outbox RENAME TO email_outbox') }
    finally { try { await host?.close() } finally { await f.close() } }
  }
}, 15000)


it.each([false, true])('真实 Redis 已连接后在队列就绪阶段取消（断网=%s），启动拒绝且数据库资源归零', async (disconnect) => {
  const f = await taskHostFixture()
  await f.queue.pause()
  const controller = new AbortController(), reason = new Error('cancel during queue readiness')
  const original = Queue.prototype.waitUntilReady
  const ready = vi.spyOn(Queue.prototype, 'waitUntilReady').mockImplementation(async function (this: Queue) {
    const client = await original.call(this)
    if (disconnect) for (const socket of f.resources.redisSockets) socket.destroy()
    controller.abort(reason)
    return client
  })
  try {
    await expect(openNativeTaskHost(f.configuration, { ...f.input, signal: controller.signal })).rejects.toBe(reason)
    expect(await f.resources.pids()).toEqual([])
  } finally { ready.mockRestore(); await f.close() }
}, 30000)


it.each(['readiness', 'scanner'] as const)('真实Redis连接保持但%s命令不返回，取消仍有界释放资源', async stage => {
  const f = await taskHostFixture()
  const controller = new AbortController(), reason = new Error('cancel blackholed startup')
  const method = stage === 'readiness' ? 'waitUntilReady' : 'getJobs'
  const originalReady = Queue.prototype.waitUntilReady, originalJobs = Queue.prototype.getJobs
  let intercepted = false
  const freeze = () => {
    if (intercepted) return
    intercepted = true
    f.resources.blackholeRedis()
    // 先让SDK发出命令，再取消；连接保持，不能依赖close事件解锁。
    setImmediate(() => controller.abort(reason))
  }
  const spy = stage === 'readiness'
    ? vi.spyOn(Queue.prototype, 'waitUntilReady').mockImplementation(function (this: Queue) { freeze(); return originalReady.call(this) })
    : vi.spyOn(Queue.prototype, 'getJobs').mockImplementation(function (this: Queue, ...args) { freeze(); return originalJobs.apply(this, args) })
  const started = Date.now()
  try {
    await expect(openNativeTaskHost(f.configuration, { ...f.input, signal: controller.signal })).rejects.toBe(reason)
    expect(intercepted, method).toBe(true)
    expect(Date.now() - started).toBeLessThan(7000)
    expect(await f.resources.pids()).toEqual([])
  } finally { spy.mockRestore(); f.resources.restoreRedis(); await f.close() }
}, 12000)
