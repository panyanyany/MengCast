import { afterEach, expect, it, vi } from 'vitest'
import { createBullMqWorker } from '../../src/server/platform/bullmq-worker'

const events = vi.hoisted(() => new Map<string, (...args: unknown[]) => void>())
vi.mock('bullmq', () => ({ Worker: class {
  on(name: string, handler: (...args: unknown[]) => void) { events.set(name, handler) }
} }))
afterEach(() => { events.clear(); vi.restoreAllMocks() })

it('失败日志关联运输与业务身份，保留原错误且不输出额外载荷', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const onError = vi.fn()
  createBullMqWorker({ options: { maxRetriesPerRequest: null } } as never,
    { queueName: 'video', prefix: 'test', process: async () => {}, onError })
  const error = new Error('provider protocol broken')
  events.get('failed')!({ id: 'job-1', attemptsMade: 2,
    data: { generationId: 'generation-1', kind: 'poll', secret: 'must-not-log' } }, error)
  expect(log).toHaveBeenCalledExactlyOnceWith('Video queue job failed', {
    queue: 'video', jobId: 'job-1', generationId: 'generation-1', kind: 'poll', attemptsMade: 2,
  }, error)
  expect(log.mock.calls[0][2]).toBe(error)
  expect(JSON.stringify(log.mock.calls)).not.toContain('must-not-log')
  // 底层连接错误继续交给既有宿主边界，业务失败不会被重复记录。
  events.get('error')!(error)
  expect(onError).toHaveBeenCalledExactlyOnceWith(error)
})
