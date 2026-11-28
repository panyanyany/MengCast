import { afterEach, expect, it, vi } from 'vitest'
import { defaultStyle, site } from '../../src/config/site'
import { ledgerStatements } from '../../src/server/credits'
import { handleVideoJob } from '../../src/server/jobs'
import * as video from '../../src/server/video'
import { createBusinessHarness } from './business-harness'

const seed = { userId: 'owner', orderId: 'order', generationId: 'generation' }, now = '2035-01-01T00:00:00.000Z'
afterEach(() => vi.restoreAllMocks())

/** 真实入账和生成扣费建立三账一致夹具，服务商完整可执行但不访问外网。 */
async function setup(status: 'queued' | 'processing') {
  const h = await createBusinessHarness('d1')
  await h.seed(seed)
  await h.d1!.batch(ledgerStatements(h.d1!, { userId: 'owner', delta: 20, reason: 'admin_adjust', idempotencyKey: 'fixture:grant' }, now))
  await h.d1!.batch(ledgerStatements(h.d1!, { userId: 'owner', delta: -10, reason: 'generation', refId: 'generation', idempotencyKey: 'generation:generation' }, now))
  await h.database.execute("INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at) VALUES ('upload','owner','uploads/owner/image','image/png',8,?)", [now])
  const duration = site.durations[0]
  await h.database.execute(`UPDATE generations SET template_id=?,duration_id=?,duration_seconds=?,status=?,provider_request_id=?,
    provider_meta='{"original":true}',attempts=2,created_at=?,updated_at=? WHERE id='generation'`,
  [defaultStyle.id, duration.id, duration.seconds, status, status === 'processing' ? 'original-job' : null, now, now])
  const submit = vi.fn(async () => ({ requestId: 'submitted-job', meta: { submitted: true } }))
  const poll = vi.fn(async () => ({ state: 'pending' as const }))
  vi.spyOn(video, 'getVideoProvider').mockReturnValue({ id: 'mock', submit, status: poll, costCents: () => 7 })
  const send = vi.fn(async () => {})
  const env = { APP_ENV: 'development', DB: h.d1, KV: h.kv, SITE_URL: 'http://localhost', SESSION_SECRET: 'fixture-signing-secret-that-is-long-enough', VIDEO_QUEUE: { send } } as unknown as Env
  return { ...h, env, submit, poll, send }
}

/** 全行快照包含原始扣费分配，门禁不能改状态、次数、时间或擅自退款。 */
async function rows(h: Awaited<ReturnType<typeof setup>>) {
  const result = []
  for (const table of ['generations', 'users', 'credit_ledger', 'credit_grants', 'credit_allocations', 'admin_audit', 'email_outbox']) {
    result.push(await h.database.query(`SELECT * FROM ${table} ORDER BY 1,2`))
  }
  return result
}

/** 核对实际外部付费调用和持久结果，不能靠缺凭据或不完整provider假红。 */
async function unchanged(h: Awaited<ReturnType<typeof setup>>, before: Awaited<ReturnType<typeof rows>>) {
  expect(await rows(h)).toEqual(before)
  expect(h.submit).not.toHaveBeenCalled()
  expect(h.poll).not.toHaveBeenCalled()
  expect(h.send).not.toHaveBeenCalled()
  expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
}

for (const field of ['removed_at', 'expired_at'] as const) for (const value of ['blocked', '']) {
  for (const status of ['queued', 'processing'] as const) {
    it(`实际旧入口拒绝${status}的${field}=${JSON.stringify(value)}，不消费或变更账务`, async () => {
      const h = await setup(status)
      try {
        await h.database.execute(`UPDATE generations SET ${field}=?`, [value])
        const before = await rows(h)
        await handleVideoJob(h.env, { kind: status === 'queued' ? 'submit' : 'poll', generationId: 'generation' })
        await unchanged(h, before)
      } finally { await h.close() }
    })
  }
}

for (const field of ['removed_at', 'expired_at'] as const) {
  it(`旧queued快照到实际抢占前新增${field}，条件UPDATE不能抢占/增加attempts/退款`, async () => {
    const h = await setup('queued')
    let entered: () => void = () => {}, resume: () => void = () => {}, task: Promise<void> | undefined
    const paused = new Promise<void>(resolve => { entered = resolve }), gate = new Promise<void>(resolve => { resume = resolve })
    // 仅暂停真实UPDATE执行点，所有读取和运行仍由原D1数据库返回真实行。
    const db = new Proxy(h.d1!, { get(target, key) {
      if (key === 'prepare') return (sql: string) => {
        const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, { get(s, k) {
          if (k === 'bind') return (...values: unknown[]) => wrap(s.bind(...values))
          if (k === 'run' && sql.includes("SET status = 'processing'")) return async () => { entered(); await gate; return s.run() }
          const value = Reflect.get(s, k)
          return typeof value === 'function' ? value.bind(s) : value
        } })
        return wrap(target.prepare(sql))
      }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    } })
    try {
      task = handleVideoJob({ ...h.env, DB: db }, { kind: 'submit', generationId: 'generation' })
      await Promise.race([paused, task.then(() => { throw new Error('Submit did not reach actual claim UPDATE') })])
      await h.database.execute(`UPDATE generations SET ${field}='logical-cleanup'`)
      const before = await rows(h)
      resume()
      await task
      await unchanged(h, before)
      expect(await h.database.first('SELECT status,attempts FROM generations')).toEqual({ status: 'queued', attempts: 2 })
    } finally {
      resume()
      await task?.catch(() => {})
      await h.close()
    }
  })
}

for (const status of ['queued', 'processing'] as const) {
  it(`合法${status}的NULL标记正常执行，不误拦提交或轮询`, async () => {
    const h = await setup(status)
    try {
      const finance = (await rows(h)).slice(1)
      await handleVideoJob(h.env, { kind: status === 'queued' ? 'submit' : 'poll', generationId: 'generation' })
      expect(h.submit).toHaveBeenCalledTimes(status === 'queued' ? 1 : 0)
      expect(h.poll).toHaveBeenCalledTimes(status === 'processing' ? 1 : 0)
      expect(h.send).toHaveBeenCalledExactlyOnceWith({ kind: 'poll', generationId: 'generation' }, { delaySeconds: 2 })
      expect(await h.database.first('SELECT status,attempts,provider_request_id,refunded,removed_at,expired_at FROM generations')).toEqual({
        status: 'processing', attempts: status === 'queued' ? 3 : 2, provider_request_id: status === 'queued' ? 'submitted-job' : 'original-job', refunded: 0, removed_at: null, expired_at: null,
      })
      expect((await rows(h)).slice(1)).toEqual(finance)
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
    } finally { await h.close() }
  })
}
