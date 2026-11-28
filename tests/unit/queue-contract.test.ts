import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { site } from '#/config/site'
import { dispatchVideoJob } from '#/server/platform/queue'
import { handleVideoJob } from '#/server/jobs'
import { d1Shim, migrate } from './d1-sqlite'

const { submit, status, send } = vi.hoisted(() => ({ submit: vi.fn(), status: vi.fn(), send: vi.fn() }))
vi.mock('#/server/video', () => ({ getVideoProvider: () => ({ id: 'mock', submit, status }) }))

it('非法消息不能触及任何业务handler', async () => {
  const handlers = { submit: vi.fn(), poll: vi.fn() }
  for (const payload of [null, [], 'poll', {}, { kind: 'other', generationId: 'g' },
    { kind: 'poll', generationId: '' }, { kind: 'submit', generationId: '   ' },
    { kind: 'submit', generationId: 1 }, { kind: 'poll', generationId: 'g', extra: true }]) {
    await expect(dispatchVideoJob(payload, handlers)).rejects.toThrow('Invalid video job message')
  }
  expect(handlers.submit).not.toHaveBeenCalled(); expect(handlers.poll).not.toHaveBeenCalled()
})

it('严格分发submit/poll，未知业务异常保留原对象与stack', async () => {
  const original = new Error('handler failure')
  const handlers = { submit: vi.fn(async () => {}), poll: vi.fn(async () => { throw original }) }
  await dispatchVideoJob({ kind: 'submit', generationId: 'generation' }, handlers)
  expect(handlers.submit).toHaveBeenCalledWith('generation')
  const failure = await dispatchVideoJob({ kind: 'poll', generationId: 'generation' }, handlers).catch(error => error)
  expect(failure).toBe(original); expect(failure.stack).toBe(original.stack)
})

let sqlite: DatabaseSync
let env: Env
/** 原生SQLite迁移和真实任务入口，只有付费服务商与队列是外部边界。 */
beforeEach(() => {
  sqlite = new DatabaseSync(':memory:'); migrate(sqlite)
  submit.mockReset().mockResolvedValue({ requestId: 'paid-once', meta: {} })
  status.mockReset(); send.mockReset().mockResolvedValue(undefined)
  env = { DB: d1Shim(sqlite), VIDEO_QUEUE: { send }, SITE_URL: 'http://localhost', SESSION_SECRET: 'test-only' } as unknown as Env
  const now = new Date().toISOString(), duration = site.durations[0]!
  sqlite.prepare("INSERT INTO users(id,email,credits,created_at) VALUES('user','queue@example.com',0,?)").run(now)
  sqlite.prepare("INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at) VALUES('upload','user','image','image/jpeg',1,?)").run(now)
  sqlite.prepare(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,status,provider,created_at,updated_at)
    VALUES('generation','user',?,?,?,0,'upload','queued','mock',?,?)`).run(site.styles[0]!.id, duration.id, duration.seconds, now, now)
})
afterEach(() => sqlite.close())

it('实际入口重复submit和终态重投不增加付费提交或账务副作用', async () => {
  await handleVideoJob(env, { kind: 'submit', generationId: 'generation' })
  await handleVideoJob(env, { kind: 'submit', generationId: 'generation' })
  expect(submit).toHaveBeenCalledTimes(1)
  const snapshot = () => ({
    generation: sqlite.prepare("SELECT status,attempts,provider_request_id FROM generations WHERE id='generation'").get(),
    ledger: sqlite.prepare('SELECT * FROM credit_ledger').all(),
    grants: sqlite.prepare('SELECT * FROM credit_grants').all(),
    balance: sqlite.prepare('SELECT credits FROM users').all(),
  })
  sqlite.prepare("UPDATE generations SET status='succeeded' WHERE id='generation'").run()
  const terminal = snapshot()
  for (const kind of ['submit', 'poll'] as const) await handleVideoJob(env, { kind, generationId: 'generation' })
  expect(snapshot()).toEqual(terminal)
  expect(terminal.ledger).toEqual([]); expect(terminal.grants).toEqual([])
  expect(submit).toHaveBeenCalledTimes(1); expect(status).not.toHaveBeenCalled()
  expect(send).toHaveBeenCalledTimes(1)
})

it('实际入口非法kind不能误当poll，校验发生在查询前', async () => {
  const db = vi.spyOn(env.DB, 'prepare')
  await expect(handleVideoJob(env, { kind: 'invalid', generationId: 'generation' })).rejects.toThrow('Invalid video job message')
  expect(db).not.toHaveBeenCalled(); expect(status).not.toHaveBeenCalled(); expect(submit).not.toHaveBeenCalled()
})
