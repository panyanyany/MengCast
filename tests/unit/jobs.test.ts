import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleVideoJob } from '#/server/jobs'
import { d1Shim, migrate } from './d1-sqlite'

let sqlite: DatabaseSync
let sent: unknown[]
let env: Env

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:'); migrate(sqlite); sent = []
  env = { DB: d1Shim(sqlite), VIDEO_QUEUE: { send: async (message: unknown) => void sent.push(message) } } as unknown as Env
  const now = new Date().toISOString()
  sqlite.prepare('INSERT INTO users(id,email,credits,created_at) VALUES(?,?,0,?)').run('usr_1', 'u@example.com', now)
  sqlite.prepare(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,status,provider,
    provider_request_id,provider_meta,created_at,updated_at) VALUES('gen_1','usr_1','t','short',6,6,'upl_1','processing','yir','job_s',?,?,?)`)
    .run(JSON.stringify({ stage: 'scene' }), now, now)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected external HTTP in legacy job test'))
})
afterEach(() => { sqlite.close(); vi.restoreAllMocks() })

/** 全部持久事实保持原样；无计划历史不能借旧status(scene)推进第二次付费。 */
const snapshot = () => ['users', 'generations', 'generation_submissions', 'credit_ledger', 'credit_grants', 'credit_allocations']
  .map(table => sqlite.prepare(`SELECT * FROM ${table}`).all())

describe('jobs：无计划历史保持诊断与原创建时间终局', () => {
  it('旧processing scene轮询不调用含paid-next的服务商status、不改状态或排队', async () => {
    const before = snapshot()
    await handleVideoJob(env, { kind: 'poll', generationId: 'gen_1' })
    expect(snapshot()).toEqual(before); expect(sent).toEqual([]); expect(fetch).not.toHaveBeenCalled()
    expect(console.error).toHaveBeenCalledWith('provider submission outcome unknown', { generationId: 'gen_1', provider: 'yir' })
  })
  it('曾尝试queued重投不能恢复付费许可或创建新计划', async () => {
    sqlite.prepare("UPDATE generations SET status='queued',attempts=1,provider_request_id=NULL WHERE id='gen_1'").run()
    const before = snapshot()
    await handleVideoJob(env, { kind: 'submit', generationId: 'gen_1' })
    expect(snapshot()).toEqual(before); expect(sent).toEqual([]); expect(fetch).not.toHaveBeenCalled()
  })
  it('新queued风格失效明确抛错而不使用通用processing退款或外发', async () => {
    sqlite.prepare("UPDATE generations SET status='queued',attempts=0,template_id='gone-v1',provider_request_id=NULL WHERE id='gen_1'").run()
    sqlite.prepare(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,sha256,created_at,write_state)
      VALUES('upl_1','usr_1','k','image/jpeg',1,'h',?,'ready')`).run(new Date().toISOString())
    const before = snapshot()
    await expect(handleVideoJob(env, { kind: 'submit', generationId: 'gen_1' }))
      .rejects.toThrow('Yir initial submission input is unavailable; deferred to creation timeout')
    expect(snapshot()).toEqual(before); expect(sent).toEqual([]); expect(fetch).not.toHaveBeenCalled()
  })
})
