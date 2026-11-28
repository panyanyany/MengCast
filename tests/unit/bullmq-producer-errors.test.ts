import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Redis from 'ioredis'
import { createBullMqQueue } from '#/server/platform/bullmq-queue'
import type { ApiRedis } from '#/server/platform/redis-api'

const calls = vi.hoisted(() => ({ add: vi.fn(), close: vi.fn() }))
// 仅替换运输SDK；失败优先级和诊断由真实队列适配器执行。
vi.mock('bullmq', () => ({ Queue: class {
  on() {}
  add = calls.add
  close = calls.close
} }))
let client: Redis
beforeEach(() => { vi.resetAllMocks(); client = new Redis({ lazyConnect: true }) })
afterEach(() => { client.disconnect(); vi.restoreAllMocks() })

it.each([false, true])('关闭失败主入队是否失败=%s，原异常及关闭诊断均保留', async failed => {
  const primary = new Error('enqueue unavailable'), secondary = new Error('queue close unavailable')
  if (failed) calls.add.mockRejectedValue(primary)
  calls.close.mockRejectedValue(secondary)
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const redis: ApiRedis = { run: command => command(client), close: async () => {} }
  const queue = createBullMqQueue(redis, { queueName: 'video', prefix: 'review' })
  await expect(queue.enqueue({ kind: 'submit', generationId: 'generation' })).rejects.toBe(failed ? primary : secondary)
  if (failed) expect(log).toHaveBeenCalledWith('BullMQ producer close failed', { queueName: 'video', generationId: 'generation' }, secondary)
  else expect(log).not.toHaveBeenCalled()
})
