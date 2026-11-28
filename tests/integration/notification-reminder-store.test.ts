import { describe, expect, it } from 'vitest'
import { createD1NotificationQueryStore, createPostgresNotificationQueryStore } from '../../src/server/platform/database/notification-query-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const now = Date.parse('2026-10-27T12:00:00.000Z'), dueBefore = new Date(now + 12 * 3600_000).toISOString()
/** 举报记录无财务写入，保留未解析视频、匿名举报人及NULL元数据。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  const store = h.d1 ? createD1NotificationQueryStore(h.d1) : createPostgresNotificationQueryStore(h.pool!)
  const markers = Array.from({ length: 6 }, (_, i) => h.d1 ? '?' : `$${i+1}`).join(',')
  return { ...h, store,
    insert: (id: string, due: string, status = 'open', stage = 0) => h.database.execute(
      `INSERT INTO takedown_requests(id,reporter_name,reporter_email,content_ref,reason,due_at,status,reminder_stage,created_at)
       VALUES (${markers},${h.d1 ? '?' : '$7'},${h.d1 ? '?' : '$8'},'2026-10-27T00:00:00.000Z')`,
      [id, 'Reporter', 'reporter@example.com', 'unresolved', 'copyright', due, status, stage]),
    rows: () => h.database.query<Record<string, unknown>>('SELECT * FROM takedown_requests ORDER BY id') }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}提醒候选与阶段存储`, () => {
  it('精确12小时含边界、overdue、open与stage<2，原行NULL/数字完整返回', async () => {
    const h = await setup(backend)
    try {
      await h.insert('overdue', new Date(now-1).toISOString(), 'open', 1)
      await h.insert('boundary', dueBefore)
      await h.insert('future', new Date(Date.parse(dueBefore)+1).toISOString())
      await h.insert('done', new Date(now-2).toISOString(), 'open', 2)
      await h.insert('removed', new Date(now-3).toISOString(), 'removed')
      await h.insert('rejected', new Date(now-4).toISOString(), 'rejected')
      const rows = await h.store.dueReminders({ dueBefore })
      expect(rows.map(row => row.id)).toEqual(['overdue', 'boundary'])
      expect(rows).toEqual(await h.database.query("SELECT * FROM takedown_requests WHERE id IN ('overdue','boundary') ORDER BY due_at"))
      expect(rows[0]).toMatchObject({ reminder_stage: 1, reporter_user_id: null, generation_id: null, locale: null, is_depicted: 0, resolution_note: null })
    } finally { await h.close() }
  })
  it('绑定可选id与截止值，空集和注入均不扩大读取，不产生写入', async () => {
    const h = await setup(backend)
    try {
      expect(await h.store.dueReminders({ dueBefore })).toEqual([])
      await h.insert('first', new Date(now).toISOString()); await h.insert('second', dueBefore, 'open', 1)
      const before = await h.rows()
      expect((await h.store.dueReminders({ dueBefore, takedownId: 'second' })).map(row => row.id)).toEqual(['second'])
      expect(await h.store.dueReminders({ dueBefore, takedownId: "first' OR 1=1 --" })).toEqual([])
      expect(await h.store.dueReminders({ dueBefore: "' OR 1=1 --" })).toEqual([])
      expect(await h.store.dueReminders({ dueBefore, takedownId: 'missing' })).toEqual([])
      expect(await h.rows()).toEqual(before)
    } finally { await h.close() }
  })
  it('逆序插入61条仍按due升序只取50，定点id不受全量前50排除', async () => {
    const h = await setup(backend)
    try {
      for (let i = 60; i >= 0; i--) await h.insert(`id${String(i).padStart(2, '0')}`, new Date(now+i*1000).toISOString())
      expect((await h.store.dueReminders({ dueBefore })).map(row => row.id)).toEqual(Array.from({ length: 50 }, (_, i) => `id${String(i).padStart(2, '0')}`))
      expect((await h.store.dueReminders({ dueBefore, takedownId: 'id60' })).map(row => row.id)).toEqual(['id60'])
      expect(await h.rows()).toHaveLength(61)
    } finally { await h.close() }
  })
  it('阶段单调推进、重复或缺失零写，不增加额外status限制或修改其它列', async () => {
    const h = await setup(backend)
    try {
      await h.insert('target', dueBefore, 'removed'); await h.insert('other', dueBefore)
      const before = await h.rows()
      expect(await h.store.advanceReminder({ id: 'target', stage: 1 })).toBe(true)
      expect(await h.store.advanceReminder({ id: 'target', stage: 1 })).toBe(false)
      expect(await h.store.advanceReminder({ id: 'target', stage: 2 })).toBe(true)
      expect(await h.store.advanceReminder({ id: 'target', stage: 1 })).toBe(false)
      expect(await h.store.advanceReminder({ id: 'missing', stage: 2 })).toBe(false)
      expect(await h.store.advanceReminder({ id: "target' OR 1=1 --", stage: 2 })).toBe(false)
      expect(await h.rows()).toEqual(before.map(row => row.id === 'target' ? { ...row, reminder_stage: 2 } : row))
    } finally { await h.close() }
  })
  it('真实并发相同阶段仅一胜出，混合阶段最终2不回退', async () => {
    const h = await setup(backend)
    try {
      await h.insert('same', dueBefore); await h.insert('mixed', dueBefore)
      const same = await Promise.all(Array.from({ length: 12 }, () => h.store.advanceReminder({ id: 'same', stage: 2 })))
      expect(same.filter(Boolean)).toHaveLength(1)
      await Promise.all(Array.from({ length: 12 }, (_, i) => h.store.advanceReminder({ id: 'mixed', stage: i % 2 + 1 })))
      expect((await h.rows()).map(row => row.reminder_stage)).toEqual([2, 2])
    } finally { await h.close() }
  })
  for (const operation of ['read', 'advance'] as const) it(`${operation}真实未知驱动异常原对象/stack，失败写入全退`, async () => {
    const h = await setup(backend)
    try {
      await h.insert('target', dueBefore)
      const before = await h.rows()
      if (operation === 'read') await h.database.execute('ALTER TABLE takedown_requests RENAME TO unavailable_takedowns')
      else if (h.d1) {
        await h.database.execute('CREATE TABLE reminder_guard(ok INTEGER CONSTRAINT reminder_check CHECK(ok=1))')
        await h.database.execute('CREATE TRIGGER reminder_reject BEFORE UPDATE ON takedown_requests BEGIN INSERT INTO reminder_guard(ok) VALUES(0); END')
      } else await h.database.execute('ALTER TABLE takedown_requests ADD CONSTRAINT reminder_check CHECK(reminder_stage<2)')
      let original: unknown, stack: string | undefined
      const capture = (error: unknown) => { original = error; stack = error instanceof Error ? error.stack : undefined }
      const d1 = h.d1 && new Proxy(h.d1, { get(target, key) {
        if (key === 'prepare') return (sql: string) => {
          const wrap = (s: D1PreparedStatement): D1PreparedStatement => new Proxy(s, { get(statement, k) {
            if (k === 'bind') return (...values: unknown[]) => wrap(statement.bind(...values))
            if (k === 'all') return async () => { try { return await statement.all() } catch (error) { capture(error); throw error } }
            if (k === 'run') return async () => { try { return await statement.run() } catch (error) { capture(error); throw error } }
            const value = Reflect.get(statement, k); return typeof value === 'function' ? value.bind(statement) : value
          } })
          try { return wrap(target.prepare(sql)) } catch (error) { capture(error); throw error }
        }
        const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value
      } })
      const pg = h.pool && { async query(sql: string, values?: unknown[]) { try { return await h.pool!.query(sql, values) } catch (error) { capture(error); throw error } } }
      const store = d1 ? createD1NotificationQueryStore(d1) : createPostgresNotificationQueryStore(pg!)
      const error = await (operation === 'read' ? store.dueReminders({ dueBefore }) : store.advanceReminder({ id: 'target', stage: 2 })).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error); expect(error).toBe(original); expect((error as Error).stack).toBe(stack); expect(stack).toBeTruthy()
      if (operation === 'advance') expect(await h.rows()).toEqual(before)
    } finally { await h.close() }
  })
})
it('PG真实行锁等待后重新检查阶段，不以旧候选把2降为1', async () => {
  const h = await setup('postgres'), holder = await h.pool!.connect(), waiter = await h.pool!.connect()
  let pending: Promise<boolean> | undefined
  try {
    await h.insert('target', dueBefore)
    await holder.query('BEGIN'); await holder.query("UPDATE takedown_requests SET reminder_stage=2 WHERE id='target'")
    const pid = Number((await waiter.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)
    pending = createPostgresNotificationQueryStore(waiter).advanceReminder({ id: 'target', stage: 1 })
    let blocked = false
    for (let i = 0; i < 100; i++) {
      const row = (await h.pool!.query('SELECT cardinality(pg_blocking_pids($1)) AS n', [pid])).rows[0]
      if (Number(row.n) > 0) { blocked = true; break }
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(blocked).toBe(true)
    await holder.query('COMMIT'); expect(await pending).toBe(false)
    expect(await h.rows()).toMatchObject([{ id: 'target', reminder_stage: 2 }])
  } finally { await holder.query('ROLLBACK'); if (pending) await pending; holder.release(); waiter.release(); await h.close() }
})
