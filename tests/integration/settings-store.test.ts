import { describe, expect, it } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { createD1SettingsStore, createPostgresSettingsStore } from '../../src/server/platform/database/settings-store'

for (const backend of ['d1', 'postgres'] as const) describe(`运营设置读取 ${backend}`, () => {
  /** 每个场景独占真实数据库，坏 JSON 也作为 TEXT 保存而非测试层解析。 */
  async function setup() {
    const h = await createBusinessHarness(backend)
    const store = h.d1 ? createD1SettingsStore(h.d1) : createPostgresSettingsStore(h.pool!)
    const p = (index: number) => backend === 'd1' ? '?' : `$${index}`
    return { ...h, store, insert: (key: string, value: string, by: string | null = null) => h.database.execute(
      `INSERT INTO settings(key,value,updated_by,updated_at) VALUES (${p(1)},${p(2)},${p(3)},${p(4)})`, [key, value, by, '2026-10-27T00:00:00.000Z']) }
  }
  it('缺行返回空集合，不在数据库适配器填入业务默认值', async () => {
    const h = await setup()
    try {
      expect(await h.store.loadRows()).toEqual([])
      expect(await h.store.listOverrides()).toEqual([])
    } finally { await h.close() }
  })
  it('多个覆盖保留原始TEXT及未知旧字段，元信息排序且只暴露邮箱', async () => {
    const h = await setup()
    try {
      await h.database.execute("INSERT INTO users(id,email,name,created_at) VALUES ('editor','editor@example.com','private name','now')")
      await h.insert('signupBonusCredits', '12', 'editor')
      await h.insert('announcement.en', '"hello\\nworld"', 'deleted-editor')
      await h.insert('deleted.legacy', '{broken legacy')
      await h.insert('maintenance', '{broken known', 'editor')
      expect((await h.store.loadRows()).sort((a, b) => a.key.localeCompare(b.key))).toEqual([
        { key: 'announcement.en', value: '"hello\\nworld"' },
        { key: 'deleted.legacy', value: '{broken legacy' },
        { key: 'maintenance', value: '{broken known' },
        { key: 'signupBonusCredits', value: '12' },
      ])
      expect(await h.store.listOverrides()).toEqual([
        { key: 'announcement.en', updatedAt: '2026-10-27T00:00:00.000Z', updatedBy: null },
        { key: 'deleted.legacy', updatedAt: '2026-10-27T00:00:00.000Z', updatedBy: null },
        { key: 'maintenance', updatedAt: '2026-10-27T00:00:00.000Z', updatedBy: 'editor@example.com' },
        { key: 'signupBonusCredits', updatedAt: '2026-10-27T00:00:00.000Z', updatedBy: 'editor@example.com' },
      ])
    } finally { await h.close() }
  })
  it.each(['loadRows', 'listOverrides'] as const)('真实%s查询错误保留驱动对象与堆栈', async (method) => {
    const h = await setup()
    try {
      await h.database.execute('ALTER TABLE settings RENAME TO missing_settings')
      let original: unknown
      // 只观测真实驱动抛出的对象，不模拟查询结果或替换数据库错误。
      function observe(statement: D1PreparedStatement): D1PreparedStatement {
        return new Proxy(statement, { get(target, key) {
          if (key === 'bind') return (...args: unknown[]) => observe(target.bind(...args))
          if (key === 'all') return async () => {
            try { return await target.all() } catch (error) { original = error; throw error }
          }
          const value = Reflect.get(target, key)
          return typeof value === 'function' ? value.bind(target) : value
        } })
      }
      const store = h.d1 ? createD1SettingsStore(new Proxy(h.d1, { get(target, key) {
        if (key === 'prepare') return (sql: string) => observe(target.prepare(sql))
        return Reflect.get(target, key)
      } })) : createPostgresSettingsStore({ async query(sql, parameters) {
        try { return await h.pool!.query(sql, parameters) } catch (error) { original = error; throw error }
      } })
      await expect(store[method]()).rejects.toSatisfy((error: unknown) => error === original)
      expect(original).toBeInstanceOf(Error)
      expect((original as Error).stack).toContain('settings')
    } finally { await h.close() }
  })
})
