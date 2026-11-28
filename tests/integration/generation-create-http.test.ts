import { describe, expect, it, vi } from 'vitest'
import { defaultStyle, site } from '../../src/config/site'
import { ApiError } from '../../src/server/util'
import { setupGenerationHttp } from './generation-create-http-fixture'

const duration = site.durations[0]!
/** 同一原生HTTP合同分别实际执行D1批次及PostgreSQL事务，不mock准入和退款。 */
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}生成POST原生工厂`, () => {
  it('201冻结服务端价格/风格/provider，真实扣费后入队，合法locale只改本人', async () => {
    const f = await setupGenerationHttp(backend)
    try {
      const res = await f.request({ locale: 'zh', creditsCost: 0, provider: 'fal', mockOutcome: 'hang' })
      expect(res.status).toBe(201)
      const rows = await f.database.query<Record<string, unknown>>('SELECT * FROM generations')
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ template_id: defaultStyle.id, duration_id: duration.id,
        duration_seconds: duration.seconds, credits_cost: duration.credits, provider: 'mock', provider_meta: '{"mockOutcome":"hang"}' })
      const id = rows[0]!.id
      expect(f.enqueue.mock.calls).toEqual([[id]])
      expect(await f.database.query('SELECT delta,idempotency_key FROM credit_ledger WHERE reason=\'generation\''))
        .toEqual([{ delta: -duration.credits, idempotency_key: `generation:${id}` }])
      expect(await f.database.first("SELECT credits,locale FROM users WHERE id='owner'"))
        .toEqual({ credits: 100 - duration.credits, locale: 'zh' })
      expect(await f.database.first("SELECT locale FROM users WHERE id='other'")).toEqual({ locale: 'en' })
      expect(Number((await f.database.first<{ total: string | number }>('SELECT SUM(remaining) AS total FROM credit_grants'))!.total))
        .toBe(100 - duration.credits)
    } finally { await f.close() }
  })
  it('原拒绝顺序及无副作用：身份/维护/限流/参数/上传；合法默认style与非法locale独立', async () => {
    const f = await setupGenerationHttp(backend)
    try {
      const before = await f.snapshot()
      expect((await f.request({}, '')).status).toBe(401)
      for (const [patch, code] of [[{ durationId: 'invalid' }, 'invalid_duration'], [{ styleId: 'invalid' }, 'invalid_style'],
        [{ uploadId: 'foreign' }, 'invalid_upload'], [{ uploadId: 'missing' }, 'invalid_upload']] as const) {
        const response = await f.request(patch)
        expect(response.status).toBe(400); expect(await response.json()).toEqual({ error: code })
      }
      await f.database.execute("UPDATE uploads SET expired_at='2026-01-01' WHERE id='upload'")
      expect((await f.request()).status).toBe(400)
      await f.database.execute("UPDATE uploads SET expired_at=NULL WHERE id='upload'")
      f.limit.mockRejectedValueOnce(new ApiError(429, 'rate_limited'))
      expect((await f.request({ durationId: 'invalid' })).status).toBe(429)
      f.limit.mockRejectedValueOnce(new ApiError(503, 'rate_limit_unavailable'))
      expect((await f.request()).status).toBe(503)
      expect(await f.snapshot()).toEqual(before)
      await f.save({ maintenance: true })
      f.limit.mockClear()
      expect((await f.request({ durationId: 'invalid' })).status).toBe(503)
      expect(f.limit).not.toHaveBeenCalled()
      await f.save({ maintenance: false })
      expect((await f.request({ locale: 'invalid' })).status).toBe(201)
      expect(await f.database.first("SELECT locale FROM users WHERE id='owner'")).toEqual({ locale: 'en' })
    } finally { await f.close() }
  })
  it('同宿主真实设置版本改变日cap，session每次读当前账户状态，不能旧快照放行', async () => {
    const f = await setupGenerationHttp(backend)
    try {
      expect((await f.request()).status).toBe(201)
      await f.save({ generationDailyCap: 1 })
      const before = await f.snapshot()
      const res = await f.request()
      expect(res.status).toBe(429); expect(await res.json()).toEqual({ error: 'daily_limit' })
      expect(await f.snapshot()).toEqual(before)
      await f.database.execute("UPDATE users SET status='banned' WHERE id='owner'")
      expect((await f.request()).status).toBe(401)
      expect(f.enqueue).toHaveBeenCalledTimes(1)
    } finally { await f.close() }
  })
  it.each(['pending', 'disabled'] as const)('预检后%s竞态仍由真实原子准入拒绝，locale保既有独立写', async kind => {
    const f = await setupGenerationHttp(backend)
    try {
      f.beforeCreate.mockImplementationOnce(async () => { await f.database.execute(kind === 'pending'
        ? "UPDATE uploads SET write_state='pending' WHERE id='upload'" : "UPDATE users SET status='banned' WHERE id='owner'") })
      const res = await f.request({ locale: 'zh' })
      expect(res.status).toBe(kind === 'pending' ? 400 : 403)
      expect(await f.database.query('SELECT * FROM generations')).toEqual([])
      expect(await f.database.query("SELECT * FROM credit_ledger WHERE reason='generation'")).toEqual([])
      expect(await f.database.first("SELECT credits,locale FROM users WHERE id='owner'")).toEqual({ credits: 100, locale: 'zh' })
      expect(f.enqueue).not.toHaveBeenCalled()
    } finally { await f.close() }
  })
  it('最后一个active名额真实双HTTP竞争只一次接纳；随后预检直接拒绝', async () => {
    const f = await setupGenerationHttp(backend)
    try {
      expect((await f.request()).status).toBe(201)
      expect((await f.request()).status).toBe(201)
      expect((await Promise.all([f.request(), f.request()])).map(r => r.status).sort()).toEqual([201, 429])
      expect((await f.request()).status).toBe(429)
      expect(await f.database.query("SELECT * FROM generations WHERE status='queued'")).toHaveLength(3)
      expect(await f.database.query("SELECT * FROM credit_ledger WHERE reason='generation'")).toHaveLength(3)
      expect(f.enqueue).toHaveBeenCalledTimes(3)
    } finally { await f.close() }
  })
  it('队列拒绝走真实失败退款且唯一原路返还，失败不是成功201', async () => {
    const f = await setupGenerationHttp(backend)
    try {
      f.enqueue.mockRejectedValueOnce(new Error('isolated queue unavailable'))
      const response = await f.request()
      expect(response.status).toBe(503); expect(await response.json()).toEqual({ error: 'queue_unavailable' })
      const row = await f.database.first<{ id: string }>('SELECT id FROM generations')
      expect(await f.database.first('SELECT status,refunded FROM generations')).toEqual({ status: 'failed', refunded: 1 })
      expect(await f.database.query("SELECT delta,idempotency_key FROM credit_ledger WHERE reason='generation_refund'"))
        .toEqual([{ delta: duration.credits, idempotency_key: `generation_refund:${row!.id}` }])
      expect(await f.database.first("SELECT credits FROM users WHERE id='owner'")).toEqual({ credits: 100 })
    } finally { await f.close() }
  })
  it.each(['locale', 'refund'] as const)('%s真实尾CHECK原异常穿过HTTP，不能转默认值或成功退款', async kind => {
    const f = await setupGenerationHttp(backend)
    try {
      await f.database.execute('CREATE TABLE http_guard(ok INTEGER CONSTRAINT generation_http_tail_check CHECK(ok=1))')
      const table = kind === 'locale' ? 'users' : 'credit_ledger'
      const event = kind === 'locale' ? 'UPDATE OF locale' : 'INSERT'
      const condition = kind === 'locale' ? "NEW.locale='zh'" : "NEW.reason='generation_refund'"
      if (f.d1) await f.database.execute(`CREATE TRIGGER http_guard AFTER ${event} ON ${table} WHEN ${condition} BEGIN INSERT INTO http_guard VALUES(0); END`)
      else {
        await f.database.execute('CREATE FUNCTION http_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO http_guard VALUES(0); RETURN NEW; END $$')
        await f.database.execute(`CREATE TRIGGER http_guard AFTER ${event} ON ${table} FOR EACH ROW WHEN (${condition}) EXECUTE FUNCTION http_guard()`)
      }
      let original: unknown, stack: string | undefined
      // 观测真实store失败，不替换查询或凭空抛模拟数据库异常。
      const observe = async <T>(run: () => Promise<T>) => {
        try { return await run() } catch (error) { original = error; stack = error instanceof Error ? error.stack : undefined; throw error }
      }
      if (kind === 'locale') {
        const save = f.preflight.rememberLocale.bind(f.preflight)
        vi.spyOn(f.preflight, 'rememberLocale').mockImplementation((...args) => observe(() => save(...args)))
      } else {
        const fail = f.creation.failure.store.fail.bind(f.creation.failure.store)
        vi.spyOn(f.creation.failure.store, 'fail').mockImplementation(command => observe(() => fail(command)))
        f.enqueue.mockRejectedValueOnce(new Error('isolated queue failure'))
      }
      const before = await f.snapshot()
      expect((await f.request({ locale: 'zh' })).status).toBe(500)
      expect(f.caught()).toBe(original)
      expect(original).toBeInstanceOf(Error)
      expect(original instanceof Error ? original.stack : undefined).toBe(stack)
      expect(stack).toBeTruthy()
      if (kind === 'locale') expect(await f.snapshot()).toEqual(before)
      else {
        expect(await f.database.first('SELECT status,refunded FROM generations')).toEqual({ status: 'queued', refunded: 0 })
        expect(await f.database.query("SELECT * FROM credit_ledger WHERE reason='generation_refund'")).toEqual([])
        expect(await f.database.first("SELECT credits,locale FROM users WHERE id='owner'")).toEqual({ credits: 100 - duration.credits, locale: 'zh' })
      }
    } finally { await f.close() }
  })
})
