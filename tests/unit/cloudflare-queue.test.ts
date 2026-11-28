import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import type { VideoJobMessage } from '#/server/platform/queue'
import { consumeCloudflareVideoBatch } from '#/server/platform/cloudflare-queue'
import { handleDeadLetter, handleVideoJob } from '#/server/jobs'
import { ledgerStatements } from '#/server/credits'
import { d1Shim, migrate } from './d1-sqlite'

const { status, send } = vi.hoisted(() => ({ status: vi.fn(), send: vi.fn() }))
vi.mock('#/server/video', () => ({ getVideoProvider: () => ({ id: 'mock', status }) }))
vi.mock(import('#/server/notifications'), async importOriginal => ({ ...await importOriginal(), notifyGenerationFinished: async () => {} }))
afterEach(() => vi.restoreAllMocks())
/** 只有平台消息边界是替身，ack/retry结果保留可观察。 */
function message(body: unknown, attempts = 1): Message<unknown> {
  return { id: 'test', timestamp: new Date(), body, attempts, ack: vi.fn(), retry: vi.fn() }
}
it('成功才ack，原异常记日志并有界退避，单项失败不阻断后项', async () => {
  const error = new Error('dependency unavailable')
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const messages = [message({ kind: 'submit', generationId: 'bad' }, 1),
    message({ kind: 'poll', generationId: 'good' }), message({ kind: 'poll', generationId: 'bad' }, 9)]
  const process = vi.fn(async (job: VideoJobMessage) => { if (job.generationId === 'bad') throw error })
  await consumeCloudflareVideoBatch({ queue: 'video', messages }, { process, deadLetter: vi.fn() })
  expect(messages[0]!.ack).not.toHaveBeenCalled()
  expect(messages[0]!.retry).toHaveBeenCalledWith({ delaySeconds: 20 })
  expect(messages[1]!.ack).toHaveBeenCalledOnce(); expect(messages[1]!.retry).not.toHaveBeenCalled()
  expect(messages[2]!.retry).toHaveBeenCalledWith({ delaySeconds: 300 })
  expect(log.mock.calls[0]![2]).toBe(error)
  expect((log.mock.calls[0]![2] as Error).stack).toBe(error.stack)
})

it('DLQ严格校验，异常retry不ack且后续仍处理', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const failure = new Error('refund unavailable')
  const deadLetter = vi.fn(async (job: VideoJobMessage) => { if (job.generationId === 'bad') throw failure })
  const invalid = message({ kind: 'unknown', generationId: 'good' })
  const bad = message({ kind: 'submit', generationId: 'bad' })
  const good = message({ kind: 'poll', generationId: 'good' })
  await consumeCloudflareVideoBatch({ queue: 'video-dlq', messages: [invalid, bad, good] }, { process: vi.fn(), deadLetter })
  expect(deadLetter).toHaveBeenCalledTimes(2)
  for (const item of [invalid, bad]) { expect(item.retry).toHaveBeenCalledWith(); expect(item.ack).not.toHaveBeenCalled() }
  expect(good.ack).toHaveBeenCalledOnce()
})

/** 原生账务退款通过现有failGeneration，不能在适配器复制退款SQL。 */
it('真实SQLite重复/终态DLQ只退款一次，正常延迟poll成功ack不消耗错误重试', async () => {
  const sqlite = new DatabaseSync(':memory:'); migrate(sqlite)
  const db = d1Shim(sqlite) as unknown as D1Database
  const env = { DB: db, VIDEO_QUEUE: { send } } as unknown as Env
  const handlers = { process: (job: Parameters<typeof handleDeadLetter>[1]) => handleVideoJob(env, job),
    deadLetter: (job: Parameters<typeof handleDeadLetter>[1]) => handleDeadLetter(env, job) }
  vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const now = new Date().toISOString()
    sqlite.prepare("INSERT INTO users(id,email,created_at) VALUES('u','queue@example.com',?)").run(now)
    sqlite.prepare(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,status,provider,provider_request_id,created_at,updated_at)
      VALUES('g','u','style','short',5,5,'upload','processing','mock','provider-job',?,?)`).run(now, now)
    await db.batch(ledgerStatements(db, { userId: 'u', delta: 10, reason: 'admin_adjust', idempotencyKey: 'initial' }))
    await db.batch(ledgerStatements(db, { userId: 'u', delta: -5, reason: 'generation', refId: 'g', idempotencyKey: 'generation:g' }))
    status.mockReset().mockResolvedValue({ state: 'pending' }); send.mockReset().mockResolvedValue(undefined)
    const poll = message({ kind: 'poll', generationId: 'g' }, 4)
    await consumeCloudflareVideoBatch({ queue: 'video', messages: [poll] }, handlers)
    expect(send).toHaveBeenCalledWith({ kind: 'poll', generationId: 'g' }, { delaySeconds: 2 })
    expect(poll.ack).toHaveBeenCalledOnce(); expect(poll.retry).not.toHaveBeenCalled()
    const first = message({ kind: 'submit', generationId: 'g' })
    await consumeCloudflareVideoBatch({ queue: 'video-dlq', messages: [first] }, handlers)
    const snapshot = () => ['users', 'generations', 'credit_ledger', 'credit_grants', 'credit_allocations']
      .map(table => sqlite.prepare(`SELECT * FROM ${table}`).all())
    const refunded = snapshot()
    const duplicate = message({ kind: 'poll', generationId: 'g' })
    await consumeCloudflareVideoBatch({ queue: 'video-dlq', messages: [duplicate] }, handlers)
    expect(snapshot()).toEqual(refunded)
    expect(first.ack).toHaveBeenCalledOnce(); expect(duplicate.ack).toHaveBeenCalledOnce()
    expect(sqlite.prepare('SELECT credits FROM users').get()).toEqual({ credits: 10 })
    expect(sqlite.prepare("SELECT delta FROM credit_ledger WHERE idempotency_key='generation_refund:g'").all()).toEqual([{ delta: 5 }])
    sqlite.prepare("UPDATE generations SET status='succeeded' WHERE id='g'").run()
    const terminal = snapshot()
    await consumeCloudflareVideoBatch({ queue: 'video-dlq', messages: [message({ kind: 'submit', generationId: 'g' })] }, handlers)
    expect(snapshot()).toEqual(terminal)
  } finally { sqlite.close() }
})
