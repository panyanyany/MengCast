import { describe, expect, it } from 'vitest'
import { createD1VisitStatsStore, createPostgresVisitStatsStore } from '../../src/server/platform/database/visit-stats-store'
import type { VisitStatsKey } from '../../src/server/visit-stats-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const key: VisitStatsKey = { day: '2026-10-27', source: 'search', medium: 'organic', country: 'CN', device: 'desktop' }
/** 真双库只写统计，不模拟DB结果，也不涉及账务或HTTP分类。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  const store = h.d1 ? createD1VisitStatsStore(h.d1) : createPostgresVisitStatsStore(h.pool!)
  return { ...h, store }
}
/** 真正run/query抛错的对象被观测后交回适配器，未知约束不能被当作联合键重试。 */
async function originalFailure(h: Awaited<ReturnType<typeof setup>>, input: VisitStatsKey) {
  let original: unknown, stack: string | undefined
  const capture = (error: unknown) => { original = error; stack = error instanceof Error ? error.stack : undefined }
  const d1 = h.d1 && new Proxy(h.d1, { get(target, name) {
    if (name === 'prepare') return (sql: string) => {
      const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, { get(s, k) {
        if (k === 'bind') return (...values: unknown[]) => wrap(s.bind(...values))
        if (k === 'run') return async () => { try { return await s.run() } catch (error) { capture(error); throw error } }
        const value = Reflect.get(s, k); return typeof value === 'function' ? value.bind(s) : value
      } })
      try { return wrap(target.prepare(sql)) } catch (error) { capture(error); throw error }
    }
    const value = Reflect.get(target, name); return typeof value === 'function' ? value.bind(target) : value
  } })
  const pg = h.pool && { async query(sql: string, parameters?: unknown[]) {
    try { return await h.pool!.query(sql, parameters) } catch (error) { capture(error); throw error }
  } }
  const store = d1 ? createD1VisitStatsStore(d1) : createPostgresVisitStatsStore(pg!)
  const error: unknown = await store.increment(input).catch((error: unknown) => error)
  expect(error).toBeInstanceOf(Error); expect(error).toBe(original)
  expect((error as Error).stack).toBe(stack); expect(stack).toBeTruthy()
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}访问统计原生写入`, () => {
  it('首次1、同五维联合键每次加1，完整原字段不改写', async () => {
    const h = await setup(backend)
    try {
      await h.store.increment(key)
      expect(await h.database.query('SELECT * FROM visit_stats')).toEqual([{ ...key, visits: 1 }])
      await h.store.increment(key)
      expect(await h.database.query('SELECT * FROM visit_stats')).toEqual([{ ...key, visits: 2 }])
    } finally { await h.close() }
  })
  it('day/source/medium/country/device任一不同均隔离，不能误加其它维度', async () => {
    const h = await setup(backend)
    try {
      await h.store.increment(key)
      const keys = Object.keys(key) as Array<keyof VisitStatsKey>
      for (const dimension of keys) {
        const input = { ...key, [dimension]: `different-${dimension}` }
        await h.store.increment(input); await h.store.increment(input)
      }
      const rows = await h.database.query<Record<string, unknown>>('SELECT * FROM visit_stats')
      expect(rows).toHaveLength(6); expect(rows.find(row => row.day === key.day && row.source === key.source && row.medium === key.medium && row.country === key.country && row.device === key.device)?.visits).toBe(1)
      expect(rows.filter(row => row.visits === 2)).toHaveLength(5)
    } finally { await h.close() }
  })
  it('40个并发同键调用不丢累加，另键同时独立计数', async () => {
    const h = await setup(backend)
    try {
      await Promise.all(Array.from({ length: 40 }, (_, i) => h.store.increment(i % 2 ? key : { ...key, device: 'mobile' })))
      expect(await h.database.query('SELECT device,visits FROM visit_stats ORDER BY device')).toEqual([{ device: 'desktop', visits: 20 }, { device: 'mobile', visits: 20 }])
    } finally { await h.close() }
  })
  it('五字段全绑定，SQL/引号/空格原值保存，不混入来源分类', async () => {
    const h = await setup(backend)
    try {
      const input = { day: "x'); DROP TABLE visit_stats; --", source: "a'b", medium: ' email ', country: '中文', device: 'custom-device' }
      await h.store.increment(input)
      expect(await h.database.query('SELECT * FROM visit_stats')).toEqual([{ ...input, visits: 1 }])
    } finally { await h.close() }
  })
  it('真实未知CHECK失败保原对象stack，原访问计数不变', async () => {
    const h = await setup(backend)
    try {
      await h.store.increment(key)
      if (h.d1) {
        await h.database.execute('CREATE TABLE visit_guard(ok INTEGER CONSTRAINT visit_count_check CHECK(ok=1))')
        await h.database.execute('CREATE TRIGGER reject_visit BEFORE UPDATE ON visit_stats BEGIN INSERT INTO visit_guard(ok) VALUES(0); END')
      } else await h.database.execute('ALTER TABLE visit_stats ADD CONSTRAINT visit_count_check CHECK(visits<=1)')
      await originalFailure(h, key)
      expect(await h.database.query('SELECT * FROM visit_stats')).toEqual([{ ...key, visits: 1 }])
    } finally { await h.close() }
  })
  it('真实其它UNIQUE故障不能当联合键成功，原错和已写行保留', async () => {
    const h = await setup(backend)
    try {
      await h.store.increment(key)
      await h.database.execute('CREATE UNIQUE INDEX visit_source_unique ON visit_stats(source)')
      await originalFailure(h, { ...key, day: '2026-10-28' })
      expect(await h.database.query('SELECT * FROM visit_stats')).toEqual([{ ...key, visits: 1 }])
    } finally { await h.close() }
  })
  it('真实缺表保原对象stack，不吞为统计成功', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE visit_stats RENAME TO unavailable_table')
      await originalFailure(h, key)
      expect(await h.database.query('SELECT * FROM unavailable_table')).toEqual([])
    } finally { await h.close() }
  })
})
it('PG两条真实连接同键UPDATE等待行锁，提交后累加而非覆盖', async () => {
  const h = await setup('postgres'), first = await h.pool!.connect(), second = await h.pool!.connect()
  let pending: Promise<void> | undefined, committed = false
  try {
    await first.query('BEGIN')
    await createPostgresVisitStatsStore(first).increment(key)
    const pid = (await first.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    pending = createPostgresVisitStatsStore(second).increment(key)
    let blocked = false
    for (let i = 0; i < 100; i++) {
      if ((await h.pool!.query('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount! > 0) { blocked = true; break }
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(blocked).toBe(true)
    await first.query('COMMIT'); committed = true; await pending
    expect(await h.database.query('SELECT * FROM visit_stats')).toEqual([{ ...key, visits: 2 }])
  } finally {
    if (!committed) await first.query('ROLLBACK')
    await pending?.catch(() => {}); first.release(); second.release(); await h.close()
  }
})
