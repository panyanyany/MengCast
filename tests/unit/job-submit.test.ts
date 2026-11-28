import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { site } from '#/config/site'
import { ledgerStatements } from '#/server/credits'
import { createD1GenerationCreateStore } from '#/server/platform/database/d1-generation-create-store'
import { handleDeadLetter, handleVideoJob, runScheduledMaintenance } from '#/server/jobs'
import { VideoProviderError, type VideoSubmitResult } from '#/server/video/types'
import { d1Shim, migrate } from './d1-sqlite'

const { submit, send } = vi.hoisted(() => ({ submit: vi.fn<() => Promise<VideoSubmitResult>>(), send: vi.fn() }))
vi.mock('#/server/video', () => ({ getVideoProvider: () => ({ id: 'mock', submit }) }))
vi.mock('#/server/subscriptions', () => ({ grantDueSubscriptions: async () => ({ checked: 0 }) }))
vi.mock('#/server/retention', () => ({ sweepExpiredMedia: async () => ({ uploads: 0, outputs: 0 }) }))
vi.mock('#/server/reconcile', () => ({ reconcilePendingOrders: async () => ({ checked: 0 }) }))

let sqlite: DatabaseSync
let env: Env
// 使用真实迁移与数据库状态；服务商和队列才是外部副作用边界。
beforeEach(() => {
  sqlite = new DatabaseSync(':memory:')
  migrate(sqlite)
  submit.mockReset().mockResolvedValue({ requestId: 'paid-request', meta: { stage: 'accepted' } })
  send.mockReset().mockResolvedValue(undefined)
  env = { DB: d1Shim(sqlite), VIDEO_QUEUE: { send }, SITE_URL: 'http://localhost', SESSION_SECRET: 'test-only' } as unknown as Env
  const now = new Date().toISOString()
  sqlite.prepare('INSERT INTO users (id,email,credits,created_at) VALUES (?,?,0,?)').run('user', 'submit@example.com', now)
  sqlite.prepare(`INSERT INTO uploads (id,user_id,r2_key,content_type,size_bytes,sha256,created_at)
    VALUES ('upload','user','uploads/image','image/jpeg',1,'hash',?)`).run(now)
  const duration = site.durations[0]
  sqlite.prepare(`INSERT INTO generations
    (id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,status,provider,created_at,updated_at)
    VALUES ('generation','user',?,?,?,0,'upload','queued','mock',?,?)`)
    .run(site.styles[0].id, duration.id, duration.seconds, now, now)
})
afterEach(() => { vi.restoreAllMocks(); sqlite.close() })
const run = () => handleVideoJob(env, { kind: 'submit', generationId: 'generation' })
const row = () => sqlite.prepare(`SELECT status,provider_request_id,provider_meta,attempts FROM generations WHERE id='generation'`).get()

describe('提交成功后的失败不能再次调用付费生成', () => {
  it('轮询入队失败保留请求号；重投提交消息不产生第二笔外部提交', async () => {
    const failure = new Error('queue unavailable')
    send.mockRejectedValue(failure)
    await expect(run()).rejects.toBe(failure)
    expect(row()).toEqual({ status: 'processing', provider_request_id: 'paid-request', provider_meta: '{"stage":"accepted"}', attempts: 1 })
    await run()
    expect(submit).toHaveBeenCalledTimes(1)
    expect(row()).toMatchObject({ status: 'processing', provider_request_id: 'paid-request', attempts: 1 })
  })

  it('真实保存约束失败保留processing和原异常，重投不能再次付费', async () => {
    sqlite.exec(`CREATE TRIGGER reject_provider_save BEFORE UPDATE OF provider_request_id ON generations
      WHEN NEW.provider_request_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'provider_save_rejected'); END`)
    const failure: unknown = await run().catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    expect(String(failure)).toContain('provider_save_rejected')
    expect(row()).toMatchObject({ status: 'processing', provider_request_id: null, attempts: 1 })
    await run()
    expect(submit).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
  })

  it('提交本身明确可重试失败仍回queued并抛出原异常', async () => {
    const failure = new VideoProviderError('rate_limited', 'retry', true)
    submit.mockRejectedValueOnce(failure)
    await expect(run()).rejects.toBe(failure)
    expect(row()).toMatchObject({ status: 'queued', provider_request_id: null, attempts: 1 })
    await run()
    expect(row()).toMatchObject({ status: 'processing', provider_request_id: 'paid-request', attempts: 2 })
    expect(send).toHaveBeenCalledWith({ kind: 'poll', generationId: 'generation' }, { delaySeconds: 2 })
  })

  it('定时恢复仅补发已知任务的轮询，未知提交不改queued或再次付费', async () => {
    await run()
    const stale = new Date(Date.now() - 6 * 60_000).toISOString()
    sqlite.prepare("UPDATE generations SET updated_at=? WHERE id='generation'").run(stale)
    send.mockClear()
    await runScheduledMaintenance(env)
    expect(send).toHaveBeenCalledWith({ kind: 'poll', generationId: 'generation' }, undefined)
    sqlite.prepare("UPDATE generations SET provider_request_id=NULL,updated_at=? WHERE id='generation'").run(stale)
    send.mockClear()
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try { await runScheduledMaintenance(env) } finally { log.mockRestore() }
    expect(row()).toMatchObject({ status: 'processing', provider_request_id: null, attempts: 1 })
    expect(send).not.toHaveBeenCalled()
    await run()
    expect(submit).toHaveBeenCalledTimes(1)
  })
})

/** Fal只替换外部HTTP；真实D1及持久提交service由实际jobs入口执行。 */
function falTransport(body = JSON.stringify({ request_id: 'fal-paid', status_url: 'https://queue.fal.run/status', response_url: 'https://queue.fal.run/result' })) {
  Reflect.set(env, 'FAL_KEY', 'isolated-fal-key')
  sqlite.prepare("UPDATE generations SET provider='fal' WHERE id='generation'").run()
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(body, { status: 202 }))
}
const initial = () => sqlite.prepare("SELECT * FROM generation_submissions WHERE generation_id='generation'").get()
describe('默认Workers jobs实际接持久Fal初始提交', () => {
  it('实际唯一POST/冻结请求/accepted/apply及重复消息只恢复poll，attempts保持1', async () => {
    const transport = falTransport()
    await run()
    expect(transport).toHaveBeenCalledTimes(1); expect(submit).not.toHaveBeenCalled()
    expect(initial()).toMatchObject({ phase: 'accepted', request_id: 'fal-paid' })
    expect(row()).toMatchObject({ status: 'processing', provider_request_id: 'fal-paid', attempts: 1 })
    const before = initial()
    await run()
    expect(transport).toHaveBeenCalledTimes(1); expect(initial()).toEqual(before)
    expect(send).toHaveBeenCalledWith({ kind: 'poll', generationId: 'generation' }, { delaySeconds: 20 })
  })
  it.each([
    { status: 'processing', attempts: 0, request: null },
    { status: 'queued', attempts: 1, request: null },
    { status: 'queued', attempts: 0, request: 'legacy-request' },
  ])('旧无plan状态先拒绝，不因当前style无效退款：%j', async old => {
    const transport = falTransport()
    sqlite.prepare("UPDATE generations SET status=?,attempts=?,provider_request_id=?,template_id='gone' WHERE id='generation'").run(old.status, old.attempts, old.request)
    const before = sqlite.prepare("SELECT * FROM generations WHERE id='generation'").get()
    await run()
    expect(sqlite.prepare("SELECT * FROM generations WHERE id='generation'").get()).toEqual(before)
    expect(initial()).toBeUndefined(); expect(transport).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled()
  })
  it('过期上传旧快照不能退款另一实例已经accepted的付费任务', async () => {
    const transport = falTransport()
    const now = new Date().toISOString(), duration = site.durations[0]
    sqlite.prepare("DELETE FROM generations WHERE id='generation'").run()
    sqlite.prepare("UPDATE uploads SET write_state='ready' WHERE id='upload'").run()
    await env.DB.batch(ledgerStatements(env.DB, { userId: 'user', delta: 20, reason: 'purchase', idempotencyKey: 'race-grant' }, now))
    await createD1GenerationCreateStore(env.DB).create({ id: 'generation', userId: 'user', templateId: site.styles[0].id,
      durationId: duration.id, durationSeconds: duration.seconds, creditsCost: 3, uploadId: 'upload', provider: 'fal', providerMeta: null, now, dailyCap: 0 })
    sqlite.prepare("UPDATE uploads SET expired_at='2000-01-01' WHERE id='upload'").run()
    let entered = false
    let release!: () => void
    const releaseGate = new Promise<void>(resolve => { release = resolve })
    const prepare = env.DB.prepare.bind(env.DB)
    let paused = false
    // 透明保存真实SELECT结果；只暂停A，B仍使用真实store、HTTP和写回。
    vi.spyOn(env.DB, 'prepare').mockImplementation(sql => {
      const statement = prepare(sql)
      if (sql === 'SELECT * FROM uploads WHERE id=?' && !paused) {
        paused = true
        const bind = statement.bind.bind(statement)
        vi.spyOn(statement, 'bind').mockImplementationOnce((...values: unknown[]) => {
          const bound = bind(...values)
          const first = bound.first.bind(bound)
          vi.spyOn(bound, 'first').mockImplementationOnce(async <T>(column?: string): Promise<T | null> => {
            const snapshot = await (column === undefined ? first<T>() : first<T>(column))
            entered = true; await releaseGate
            return snapshot
          })
          return bound
        })
      }
      return statement
    })
    const old = run().catch((error: unknown) => error)
    try {
      // 仅界定未进入屏障的setup失败，不将等待超时当业务RED。
      await expect.poll(() => entered, { timeout: 2_000 }).toBe(true)
      sqlite.prepare("UPDATE uploads SET expired_at=NULL WHERE id='upload'").run()
      await run()
      const accepted = initial(), live = row()
      const balances = sqlite.prepare('SELECT id,credits FROM users ORDER BY id').all()
      const grants = sqlite.prepare('SELECT * FROM credit_grants ORDER BY id').all()
      const ledger = sqlite.prepare('SELECT * FROM credit_ledger ORDER BY id').all()
      release()
      const failure = await old
      expect(balances).toEqual([{ id: 'user', credits: 17 }])
      expect(sqlite.prepare('SELECT id,credits FROM users ORDER BY id').all()).toEqual(balances)
      expect(initial()).toEqual(accepted); expect(row()).toEqual(live)
      expect(initial()).toMatchObject({ phase: 'accepted', request_id: 'fal-paid' })
      expect(row()).toMatchObject({ status: 'processing', attempts: 1, provider_request_id: 'fal-paid' })
      expect(sqlite.prepare('SELECT * FROM credit_grants ORDER BY id').all()).toEqual(grants)
      expect(sqlite.prepare('SELECT * FROM credit_ledger ORDER BY id').all()).toEqual(ledger)
      expect(sqlite.prepare("SELECT * FROM credit_ledger WHERE reason='generation_refund'").all()).toEqual([])
      expect(transport).toHaveBeenCalledTimes(1)
      expect(failure).toEqual(new Error('Fal initial submission input is unavailable; deferred to creation timeout'))
    } finally { release(); await old }
  })
  it('解析原错保unknown，重复submit及stale sweep不重复POST；45分钟原规则终局', async () => {
    const transport = falTransport('{bad')
    const failure: unknown = await run().catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(SyntaxError)
    expect(initial()).toMatchObject({ phase: 'unknown' })
    expect(row()).toMatchObject({ status: 'processing', provider_request_id: null, attempts: 1 })
    const plan = initial()
    sqlite.prepare("UPDATE generations SET updated_at=? WHERE id='generation'").run(new Date(Date.now() - 6 * 60_000).toISOString())
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await run(); await runScheduledMaintenance(env)
    expect(initial()).toEqual(plan); expect(transport).toHaveBeenCalledTimes(1); expect(send).not.toHaveBeenCalled()
    sqlite.prepare("UPDATE generations SET created_at=?,updated_at=? WHERE id='generation'").run('2000-01-01', '2000-01-01')
    await runScheduledMaintenance(env)
    expect(sqlite.prepare("SELECT status,error_code,refunded FROM generations WHERE id='generation'").get())
      .toEqual({ status: 'failed', error_code: 'timeout', refunded: 1 })
    expect(transport).toHaveBeenCalledTimes(1)
  })
  it('accepted本地应用故障后sweep补submit，旧style消失仍仅恢复写回和poll', async () => {
    const transport = falTransport()
    sqlite.exec(`CREATE TRIGGER reject_fal_apply BEFORE UPDATE OF provider_request_id ON generations
      WHEN NEW.provider_request_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'fal_apply_rejected'); END`)
    await expect(run()).rejects.toThrow('fal_apply_rejected')
    expect(initial()).toMatchObject({ phase: 'accepted', request_id: 'fal-paid' })
    sqlite.exec('DROP TRIGGER reject_fal_apply')
    sqlite.prepare("UPDATE generations SET template_id='gone',updated_at=? WHERE id='generation'").run(new Date(Date.now() - 6 * 60_000).toISOString())
    send.mockClear()
    await runScheduledMaintenance(env)
    expect(send).toHaveBeenCalledWith({ kind: 'submit', generationId: 'generation' }, undefined)
    await run()
    expect(row()).toMatchObject({ status: 'processing', provider_request_id: 'fal-paid', attempts: 1 })
    expect(transport).toHaveBeenCalledTimes(1)
  })
})

/** 直接调用实际业务死信入口，不伪造MessageBatch或确认机制。 */
describe('Fal submit死信不能绕过持久提交和45分钟责任', () => {
  const dead = () => handleDeadLetter(env, { kind: 'submit', generationId: 'generation' })
  const accounting = () => ({
    users: sqlite.prepare('SELECT * FROM users ORDER BY id').all(),
    grants: sqlite.prepare('SELECT * FROM credit_grants ORDER BY id').all(),
    ledger: sqlite.prepare('SELECT * FROM credit_ledger ORDER BY id').all(),
  })
  it('accepted死信只恢复poll，不退款或重复POST', async () => {
    const transport = falTransport()
    await run()
    const before = { row: row(), plan: initial(), accounting: accounting() }
    send.mockClear()
    await dead()
    expect({ row: row(), plan: initial(), accounting: accounting() }).toEqual(before)
    expect(transport).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith({ kind: 'poll', generationId: 'generation' }, { delaySeconds: 20 })
  })
  it('真实执行尚在等待HTTP的inflight死信不退款或重复POST', async () => {
    const transport = falTransport()
    let entered = false
    let release!: () => void
    const releaseGate = new Promise<void>(resolve => { release = resolve })
    transport.mockImplementationOnce(async () => {
      entered = true; await releaseGate
      return Response.json({ request_id: 'fal-paid', status_url: 'https://queue.fal.run/status', response_url: 'https://queue.fal.run/result' })
    })
    const active = run().catch((error: unknown) => error)
    try {
      // 仅界定未进入屏障的setup失败，不将等待超时当业务RED。
      await expect.poll(() => entered, { timeout: 2_000 }).toBe(true)
      expect(initial()).toMatchObject({ phase: 'inflight' })
      const before = { row: row(), plan: initial(), accounting: accounting() }
      await dead()
      expect({ row: row(), plan: initial(), accounting: accounting() }).toEqual(before)
      expect(transport).toHaveBeenCalledTimes(1)
    } finally { release(); await active }
    expect(await active).toBeUndefined()
  })
  it('无plan无效输入死信仍抛诊断而非提前退款', async () => {
    const transport = falTransport()
    sqlite.prepare("UPDATE generations SET template_id='gone' WHERE id='generation'").run()
    const before = { row: row(), accounting: accounting() }
    await expect(dead()).rejects.toThrow('Fal initial submission input is unavailable; deferred to creation timeout')
    expect({ row: row(), accounting: accounting() }).toEqual(before)
    expect(initial()).toBeUndefined(); expect(transport).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })
})
