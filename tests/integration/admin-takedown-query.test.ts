import { describe, expect, it } from 'vitest'
import { createD1AdminTakedownQueryStore, createPostgresAdminTakedownQueryStore } from '../../src/server/platform/database/admin-takedown-query-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const page = { limit: 50, offset: 0 }
/** 普通读取夹具只建立零余额用户和排队任务，不伪造任何账务或处理动作。 */
async function setup(backend: BusinessBackend, seeded = true) {
  const h = await createBusinessHarness(backend)
  const p = (index: number) => h.d1 ? '?' : `$${index}`
  if (seeded) {
    await h.seed({ userId: 'owner', orderId: 'order', generationId: 'g1' })
    await h.database.execute("UPDATE users SET status='deleted' WHERE id='owner'")
    await h.database.execute("UPDATE generations SET output_r2_key='private/output',removed_at='2026-01-01' WHERE id='g1'")
    await h.database.execute("INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,provider,created_at,updated_at) VALUES('g2','owner','default','short',5,10,'upload','mock','2020','2020')")
    for (const [id, generation, status, due, created] of [
      ['t1', 'g1', 'open', '2026-01-03', '2026-01-01'], ['t2', 'g2', 'open', '2026-01-01', '2026-01-02'],
      ['t3', 'missing-generation', 'open', '2026-01-02', '2026-01-03'], ['t4', null, 'removed', '2026-01-01', '2026-01-02'],
      ['t5', 'g1', 'removed', '2026-01-03', '2026-01-01'], ['t6', 'g1', 'rejected', '2026-01-02', '2026-01-03'],
    ]) await h.database.execute(`INSERT INTO takedown_requests(id,reporter_name,reporter_email,reporter_user_id,content_ref,generation_id,reason,details,is_depicted,status,due_at,created_at,locale,reminder_stage)
      VALUES (${Array.from({ length: 14 }, (_, i) => p(i + 1)).join(',')})`,
    [id, `name:${id}`, `${id}@example.com`, 'reporter', `ref:${id}`, generation, 'other', `details:${id}`, 1, status, due, created, 'zh', 2])
  }
  const store = h.d1 ? createD1AdminTakedownQueryStore(h.d1) : createPostgresAdminTakedownQueryStore(h.pool!)
  return { ...h, store }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}举报原生只读列表`, () => {
  it('空表返回空数组，不产生虚构举报', async () => {
    const h = await setup(backend, false)
    try { expect(await h.store.list({ ...page, status: 'open' })).toEqual([]) } finally { await h.close() }
  })
  it('open按due升序，完整t.*加关联排障字段，输出标志固定数字0/1', async () => {
    const h = await setup(backend)
    try {
      const rows = await h.store.list({ ...page, status: 'open' })
      expect(rows.map(row => row.id)).toEqual(['t2', 't3', 't1'])
      const raw = await h.database.first<Record<string, unknown>>("SELECT * FROM takedown_requests WHERE id='t1'")
      expect(rows[2]).toEqual({ ...raw, generation_status: 'queued', generation_removed_at: '2026-01-01', has_output: 1, owner_email: 'owner@example.com' })
      expect(rows[0]).toMatchObject({ generation_status: 'queued', generation_removed_at: null, has_output: 0, owner_email: 'owner@example.com' })
      expect(rows[1]).toMatchObject({ generation_status: null, generation_removed_at: null, has_output: 0, owner_email: null })
      expect(rows.map(row => typeof row.has_output)).toEqual(['number', 'number', 'number'])
    } finally { await h.close() }
  })
  it('非open按created倒序，NULL关联仍返回，所有status与分页参数绑定', async () => {
    const h = await setup(backend)
    try {
      const removed = await h.store.list({ ...page, status: 'removed' })
      expect(removed.map(row => row.id)).toEqual(['t4', 't5'])
      expect(removed[0]).toMatchObject({ generation_id: null, generation_status: null, generation_removed_at: null, has_output: 0, owner_email: null })
      expect((await h.store.list({ status: 'rejected', ...page })).map(row => row.id)).toEqual(['t6'])
      expect((await h.store.list({ status: 'open', limit: 1, offset: 1 })).map(row => row.id)).toEqual(['t3'])
      expect((await h.store.list({ status: 'removed', limit: 1, offset: 1 })).map(row => row.id)).toEqual(['t5'])
      expect(await h.store.list({ status: 'open', limit: 1, offset: 3 })).toEqual([])
      for (const status of ['', 'unknown', "open' OR 1=1 --", 'open DESC; DROP TABLE users; --']) expect(await h.store.list({ ...page, status })).toEqual([])
    } finally { await h.close() }
  })
  it('真实删除关联不丢举报行，owner物理缺失才null且不泄露输出key', async () => {
    const h = await setup(backend)
    try {
      const before = await h.store.list({ ...page, status: 'open' })
      expect(before.find(row => row.id === 't1')).toMatchObject({ owner_email: 'owner@example.com', has_output: 1 })
      expect(JSON.stringify(before)).not.toContain('private/output')
      // 已发布外键要求先删除零付款夹具订单，用户物理删除会级联删除任务。
      await h.database.execute("DELETE FROM orders WHERE id='order'")
      await h.database.execute("DELETE FROM users WHERE id='owner'")
      const after = await h.store.list({ ...page, status: 'open' })
      expect(after.map(row => row.id)).toEqual(['t2', 't3', 't1'])
      expect(after[2]).toMatchObject({ generation_id: 'g1', generation_status: null, generation_removed_at: null, has_output: 0, owner_email: null })
    } finally { await h.close() }
  })
  for (const table of ['takedown_requests', 'generations', 'users']) it(`${table}真实查询错误保原driver对象stack`, async () => {
    const h = await setup(backend)
    try {
      await h.database.execute(`ALTER TABLE ${table} RENAME TO unavailable_table`)
      let original: unknown, stack: string | undefined
      const capture = (error: unknown) => { original = error; stack = error instanceof Error ? error.stack : undefined }
      const d1 = h.d1 && new Proxy(h.d1, { get(target, key) {
        if (key === 'prepare') return (sql: string) => {
          const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, { get(s, k) {
            if (k === 'bind') return (...values: unknown[]) => wrap(s.bind(...values))
            if (k === 'all') return async () => { try { return await s.all() } catch (error) { capture(error); throw error } }
            const value = Reflect.get(s, k); return typeof value === 'function' ? value.bind(s) : value
          } })
          try { return wrap(target.prepare(sql)) } catch (error) { capture(error); throw error }
        }
        const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value
      } })
      const pg = h.pool && { async query(sql: string, parameters?: unknown[]) {
        try { return await h.pool!.query(sql, parameters) } catch (error) { capture(error); throw error }
      } }
      const store = d1 ? createD1AdminTakedownQueryStore(d1) : createPostgresAdminTakedownQueryStore(pg!)
      const error: unknown = await store.list({ ...page, status: 'open' }).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error); expect(error).toBe(original)
      expect((error as Error).stack).toBe(stack); expect(stack).toBeTruthy()
    } finally { await h.close() }
  })
})
