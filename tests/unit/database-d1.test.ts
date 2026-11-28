import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createD1Database } from '../../src/server/platform/database/d1'
import { d1Shim } from './d1-sqlite'

let sqlite: DatabaseSync
let database: ReturnType<typeof createD1Database>
beforeEach(() => {
  sqlite = new DatabaseSync(':memory:')
  sqlite.exec("CREATE TABLE records (id INTEGER PRIMARY KEY, name TEXT UNIQUE, enabled INTEGER, data BLOB); INSERT INTO records (name) VALUES ('first'), ('second')")
  database = createD1Database(d1Shim(sqlite) as unknown as D1Database)
})
afterEach(() => sqlite.close())

describe('D1 普通读写适配', () => {
  it.each(['query', 'first', 'execute'] as const)('%s 的坏 SQL 保留 SQLite 原始异常对象与堆栈', async (method) => {
    const originalPrepare = sqlite.prepare.bind(sqlite)
    let originalError: unknown
    // 仅观察真实 SQLite 抛错，不替换数据库执行或自有适配实现。
    const observation = vi.spyOn(sqlite, 'prepare').mockImplementation((sql) => {
      try { return originalPrepare(sql) } catch (error) { originalError = error; throw error }
    })
    try {
      const failure = await database[method]('SELECT * FROM missing_table').catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(Error)
      expect(failure).toBe(originalError)
      expect(failure).toHaveProperty('stack', expect.stringContaining('missing_table'))
    } finally {
      observation.mockRestore()
    }
  })

  it('未知唯一约束冲突继续抛错，已存数据保持不变', async () => {
    await expect(database.execute('INSERT INTO records (name) VALUES (?)', ['first'])).rejects.toThrow('UNIQUE constraint failed: records.name')
    expect(await database.first('SELECT COUNT(*) AS count FROM records')).toEqual({ count: 2 })
  })

  it('执行写入返回实际影响行数，支持空值、布尔和二进制参数', async () => {
    expect(await database.execute('UPDATE records SET enabled = ? WHERE id > ?', [true, 0])).toEqual({ changes: 2 })
    expect(await database.execute('UPDATE records SET enabled = ? WHERE id = ?', [false, 999])).toEqual({ changes: 0 })
    expect(await database.execute('INSERT INTO records (name, enabled, data) VALUES (?, ?, ?)', [null, false, new Uint8Array([1, 2])])).toEqual({ changes: 1 })
    expect(await database.first('SELECT name, enabled, data FROM records WHERE id = 3')).toEqual({ name: null, enabled: 0, data: new Uint8Array([1, 2]) })
    expect(await database.query('SELECT enabled FROM records WHERE id < 3')).toEqual([{ enabled: 1 }, { enabled: 1 }])
  })
  it('单行查询返回第一行，空结果返回 null', async () => {
    expect(await database.first('SELECT name FROM records ORDER BY id')).toEqual({ name: 'first' })
    expect(await database.first('SELECT name FROM records WHERE id = ?', [99])).toBeNull()
  })
  it('按绑定参数读取多行，并将 SQL 片段保持为普通值', async () => {
    expect(await database.query('SELECT name FROM records ORDER BY id')).toEqual([{ name: 'first' }, { name: 'second' }])
    expect(await database.query('SELECT name FROM records WHERE name = ?', ["' OR 1=1 --"])).toEqual([])
    expect(await database.query('SELECT name FROM records WHERE name = ?', ['second'])).toEqual([{ name: 'second' }])
  })
})
