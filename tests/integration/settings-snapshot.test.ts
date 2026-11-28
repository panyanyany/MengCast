import { describe, expect, it } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { createD1SettingsStore, createPostgresSettingsStore } from '../../src/server/platform/database/settings-store'

for (const backend of ['d1', 'postgres'] as const) describe(`设置版本快照 ${backend}`, () => {
  /** 独占真实数据库，数据库值仍为原始TEXT。 */
  async function setup() {
    const h = await createBusinessHarness(backend)
    const store = h.d1 ? createD1SettingsStore(h.d1) : createPostgresSettingsStore(h.pool!)
    return { ...h, store }
  }
  it('initial空表快照及当前版本均明确返回', async () => {
    const h = await setup()
    try {
      expect(await h.store.readRevision()).toBe('initial')
      expect(await h.store.readSnapshot()).toEqual({ revision: 'initial', rawRows: [] })
      await h.database.execute("INSERT INTO settings VALUES ('maintenance','{bad json',NULL,'now')")
      await h.database.execute("INSERT INTO settings VALUES ('legacy.deleted','old raw',NULL,'now')")
      await h.database.execute("UPDATE settings_state SET revision='audit-new'")
      expect(await h.store.readRevision()).toBe('audit-new')
      expect(await h.store.readSnapshot()).toEqual({ revision: 'audit-new', rawRows: [
        { key: 'legacy.deleted', value: 'old raw' }, { key: 'maintenance', value: '{bad json' },
      ] })
    } finally { await h.close() }
  })
  it.each(['readRevision', 'readSnapshot'] as const)('缺失state时%s明确失败，不默认initial', async (method) => {
    const h = await setup()
    try {
      await h.database.execute('DELETE FROM settings_state')
      await expect(h.store[method]()).rejects.toThrow('Invalid settings revision')
    } finally { await h.close() }
  })
  it.each(['', null, 42])('受损schema中的非法版本%j明确拒绝', async (value) => {
    const h = await setup()
    try {
      // 专门模拟已损坏schema，不移除生产迁移约束或放宽正常表。
      await h.database.execute('DROP TABLE settings_state')
      await h.database.execute(`CREATE TABLE settings_state(id INTEGER PRIMARY KEY,revision${backend === 'd1' ? '' : ' JSON'})`)
      await h.database.execute(`INSERT INTO settings_state VALUES (1,${backend === 'd1' ? '?' : '$1'})`, [backend === 'd1' ? value : JSON.stringify(value)])
      await expect(h.store.readRevision()).rejects.toThrow('Invalid settings revision')
      await expect(h.store.readSnapshot()).rejects.toThrow('Invalid settings revision')
    } finally { await h.close() }
  })
  it('读取结果返回前另一写者原子推进，快照仍旧旧而非旧新混合', async () => {
    const h = await setup()
    try {
      await h.database.execute("INSERT INTO settings VALUES ('maintenance','false',NULL,'now')")
      let advanced = false
      /** 写者使用真正原生事务，同时推进设置与revision。 */
      async function advance() {
        if (advanced) return
        advanced = true
        if (h.d1) await h.d1.batch([
          h.d1.prepare("UPDATE settings SET value='true'"), h.d1.prepare("UPDATE settings_state SET revision='new'"),
        ])
        else {
          const client = await h.pool!.connect()
          try {
            await client.query('BEGIN')
            await client.query("UPDATE settings SET value='true'")
            await client.query("UPDATE settings_state SET revision='new'")
            await client.query('COMMIT')
          } finally { client.release() }
        }
      }
      function observe(statement: D1PreparedStatement): D1PreparedStatement {
        return new Proxy(statement, { get(target, key) {
          if (key === 'bind') return (...args: unknown[]) => observe(target.bind(...args))
          if (key === 'all' || key === 'first') return async (...args: unknown[]) => {
            const result = await Reflect.apply(Reflect.get(target, key), target, args)
            await advance()
            return result
          }
          const value = Reflect.get(target, key)
          return typeof value === 'function' ? value.bind(target) : value
        } })
      }
      const store = h.d1 ? createD1SettingsStore(new Proxy(h.d1, { get(target, key) {
        if (key === 'prepare') return (sql: string) => observe(target.prepare(sql))
        if (key === 'batch') return async (statements: D1PreparedStatement[]) => {
          const result = await target.batch(statements); await advance(); return result
        }
        return Reflect.get(target, key)
      } })) : createPostgresSettingsStore({ async query(sql, parameters) {
        const result = await h.pool!.query(sql, parameters); await advance(); return result
      } })
      expect(await store.readSnapshot()).toEqual({ revision: 'initial', rawRows: [{ key: 'maintenance', value: 'false' }] })
      expect(advanced).toBe(true)
      expect(await h.store.readSnapshot()).toEqual({ revision: 'new', rawRows: [{ key: 'maintenance', value: 'true' }] })
    } finally { await h.close() }
  })
  it.each(['readRevision', 'readSnapshot'] as const)('真实%s驱动故障保留对象和stack', async (method) => {
    const h = await setup()
    try {
      await h.database.execute('DROP TABLE settings_state')
      let original: unknown
      function observe(statement: D1PreparedStatement): D1PreparedStatement {
        return new Proxy(statement, { get(target, key) {
          if (key === 'bind') return (...args: unknown[]) => observe(target.bind(...args))
          if (key === 'all' || key === 'first') return async (...args: unknown[]) => {
            try { return await Reflect.apply(Reflect.get(target, key), target, args) } catch (error) { original = error; throw error }
          }
          const value = Reflect.get(target, key)
          return typeof value === 'function' ? value.bind(target) : value
        } })
      }
      const store = h.d1 ? createD1SettingsStore(new Proxy(h.d1, { get(target, key) {
        if (key === 'prepare') return (sql: string) => observe(target.prepare(sql))
        if (key === 'batch') return async (statements: D1PreparedStatement[]) => {
          try { return await target.batch(statements) } catch (error) { original = error; throw error }
        }
        return Reflect.get(target, key)
      } })) : createPostgresSettingsStore({ async query(sql, parameters) {
        try { return await h.pool!.query(sql, parameters) } catch (error) { original = error; throw error }
      } })
      await expect(store[method]()).rejects.toSatisfy((error: unknown) => error === original)
      expect(original).toBeInstanceOf(Error)
      expect((original as Error).stack).toContain('settings_state')
    } finally { await h.close() }
  })
})
