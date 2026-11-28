import { describe, expect, it } from 'vitest'
import { createD1EmailOutboxStore, createPostgresEmailOutboxStore } from '../../src/server/platform/database/email-outbox-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const now = '2026-10-27T12:00:00.000Z', cutoff = '2026-09-27T12:00:00.000Z', old = '2026-09-27T11:59:59.999Z'
/** 真实原生数据与驱动错误观测；不伪造维护查询结果。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  let original: unknown, stack: string | undefined, active = 0
  const sqls: string[] = [], markers = Array.from({ length: 10 }, (_, i) => h.d1 ? '?' : `$${i+1}`).join(',')
  const capture = (error: unknown) => { original = error; stack = error instanceof Error ? error.stack : undefined }
  const d1 = h.d1 && new Proxy(h.d1, { get(target, name) {
    if (name === 'prepare') return (sql: string) => {
      const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, { get(s, key) {
        if (key === 'bind') return (...values: unknown[]) => wrap(s.bind(...values))
        if (key === 'first' || key === 'run' || key === 'all') return async () => {
          sqls.push(sql)
          try { return await s[key]() } catch (error) { capture(error); throw error }
        }
        const value = Reflect.get(s, key); return typeof value === 'function' ? value.bind(s) : value
      } })
      try { return wrap(target.prepare(sql)) } catch (error) { capture(error); throw error }
    }
    const value = Reflect.get(target, name); return typeof value === 'function' ? value.bind(target) : value
  } })
  const pool = { async connect() {
    const client = await h.pool!.connect(); active++
    return new Proxy(client, { get(target, name) {
      if (name === 'release') return (...args: Parameters<typeof target.release>) => { active--; return target.release(...args) }
      if (name === 'query') return async (sql: string, parameters?: unknown[]) => {
        sqls.push(sql)
        try { return await target.query(sql, parameters) } catch (error) { capture(error); throw error }
      }
      const value = Reflect.get(target, name); return typeof value === 'function' ? value.bind(target) : value
    } })
  } }
  const store = d1 ? createD1EmailOutboxStore(d1) : createPostgresEmailOutboxStore(pool)
  return { ...h, store, sqls, observed: () => ({ original, stack, active }), read: () => h.database.query<Record<string, unknown>>('SELECT * FROM email_outbox ORDER BY id'),
    insert: (id: string, status = 'pending', next = now, created = now, claim: string | null = 'old-claim') => h.database.execute(
      `INSERT INTO email_outbox(id,dedupe_key,template,to_email,status,attempts,last_error,next_attempt_at,created_at,delivery_claim) VALUES (${markers})`,
      [id, id, 'welcome', 'owner@example.com', status, 7, 'old-error', next, created, claim]) }
}
/** 实际驱动对象和堆栈保留，错误后连接仍可用且无专用连接残留。 */
async function originalError(h: Awaited<ReturnType<typeof setup>>, action: () => Promise<unknown>) {
  const error: unknown = await action().catch((error: unknown) => error)
  expect(error).toBeInstanceOf(Error); expect(error).toBe(h.observed().original)
  expect((error as Error).stack).toBe(h.observed().stack); expect(h.observed().stack).toBeTruthy()
  expect(h.observed().active).toBe(0); expect(await h.database.first('SELECT 1 AS available')).toEqual({ available: 1 })
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}发件箱重试维护`, () => {
  it('空集、due<=now含等号，仅pending，按next升序且只读不改状态', async () => {
    const h = await setup(backend)
    try {
      expect(await h.store.dueIds(now)).toEqual([])
      await h.insert('equal'); await h.insert('past', 'pending', old); await h.insert('future', 'pending', '2026-10-27T12:00:00.001Z')
      for (const status of ['sent', 'failed', 'skipped']) await h.insert(status, status, old)
      const before = await h.read()
      expect(await h.store.dueIds(now)).toEqual(['past', 'equal']); expect(await h.read()).toEqual(before)
      expect(h.observed().active).toBe(0)
    } finally { await h.close() }
  })
  it('61条倒序插入按时间升序精确最多50，不声称候选已发送', async () => {
    const h = await setup(backend)
    try {
      for (let i = 60; i >= 0; i--) await h.insert(`id${String(i).padStart(2, '0')}`, 'pending', new Date(Date.parse(now)-61000+i*1000).toISOString())
      expect(await h.store.dueIds(now)).toEqual(Array.from({ length: 50 }, (_, i) => `id${String(i).padStart(2, '0')}`))
      expect(await h.read()).toHaveLength(61)
    } finally { await h.close() }
  })
  it('严格created_at<30天，边界/新行保留，所有状态旧行均可删除并返回实际数量', async () => {
    const h = await setup(backend)
    try {
      for (const status of ['pending', 'sent', 'failed', 'skipped']) await h.insert(status, status, now, old)
      await h.insert('boundary', 'pending', old, cutoff); await h.insert('new', 'sent', old, now)
      const before = (await h.read()).filter(row => row.id === 'boundary' || row.id === 'new')
      expect(await h.store.purge(now)).toBe(4); expect(await h.read()).toEqual(before)
      expect(await h.store.purge(now)).toBe(0)
    } finally { await h.close() }
  })
  it('failed/skipped单UPDATE首次重置为pending，清attempts/error/claim，保留其它完整字段', async () => {
    const h = await setup(backend)
    try {
      for (const status of ['failed', 'skipped']) await h.insert(status, status, old)
      const before = await h.read()
      for (const row of before) {
        const start = h.sqls.length
        expect(await h.store.reset({ id: String(row.id), now })).toBe(true)
        expect(h.sqls.slice(start)).toHaveLength(1); expect(h.sqls[start]).toMatch(/^UPDATE email_outbox/)
        expect(await h.store.reset({ id: String(row.id), now })).toBe(false)
      }
      expect(await h.read()).toEqual(before.map(row => ({ ...row, status: 'pending', attempts: 0, last_error: null, next_attempt_at: now, delivery_claim: null })))
      expect(h.observed().active).toBe(0)
    } finally { await h.close() }
  })
  it('pending/sent/missing不可重置，id绑定不能修改其它行', async () => {
    const h = await setup(backend)
    try {
      await h.insert('pending'); await h.insert('sent', 'sent'); const before = await h.read()
      for (const id of ['pending', 'sent', 'missing', "x' OR 1=1--"]) expect(await h.store.reset({ id, now })).toBe(false)
      expect(await h.read()).toEqual(before)
    } finally { await h.close() }
  })
  it('12个真实并发reset只有一胜出，之后领取新随机身份而非旧身份', async () => {
    const h = await setup(backend)
    try {
      await h.insert('failed', 'failed')
      const results = await Promise.all(Array.from({ length: 12 }, () => h.store.reset({ id: 'failed', now })))
      expect(results.filter(Boolean)).toHaveLength(1)
      expect((await h.read())[0]).toMatchObject({ status: 'pending', attempts: 0, last_error: null, next_attempt_at: now, delivery_claim: null })
      expect(await h.store.claim({ id: 'failed', now, claim: 'new-random-identity' })).toMatchObject({ attempts: 1, delivery_claim: 'new-random-identity' })
      expect(h.observed().active).toBe(0)
    } finally { await h.close() }
  })
  it('due真实缺表原对象抛出，不能假空候选；错误后连接释放', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE email_outbox RENAME TO unavailable_outbox')
      await originalError(h, () => h.store.dueIds(now))
    } finally { await h.close() }
  })
  for (const phase of ['reset', 'purge'] as const) it(`${phase}真实命名CHECK异常原对象，整条写入全退`, async () => {
    const h = await setup(backend)
    try {
      await h.insert('a', 'failed', old, old); await h.insert('b', 'failed', old, old)
      const before = await h.read()
      await h.database.execute('CREATE TABLE maintenance_guard(ok INTEGER CONSTRAINT maintenance_check CHECK(ok=1))')
      if (h.d1) await h.database.execute(`CREATE TRIGGER maintenance_reject BEFORE ${phase === 'reset' ? 'UPDATE' : 'DELETE'} ON email_outbox BEGIN INSERT INTO maintenance_guard(ok) VALUES(0); END`)
      else {
        await h.database.execute('CREATE FUNCTION maintenance_reject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO maintenance_guard(ok) VALUES(0); RETURN OLD; END $$')
        await h.database.execute(`CREATE TRIGGER maintenance_reject BEFORE ${phase === 'reset' ? 'UPDATE' : 'DELETE'} ON email_outbox FOR EACH ROW EXECUTE FUNCTION maintenance_reject()`)
      }
      await originalError(h, () => phase === 'reset' ? h.store.reset({ id: 'a', now }) : h.store.purge(now))
      expect(await h.read()).toEqual(before)
    } finally { await h.close() }
  })
})
