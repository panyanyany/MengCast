import type { DatabaseValue } from '../contracts'
import type { RuntimeDatabase } from './contracts'

/** 将 D1 普通读写映射到共用数据库能力；事务由独立接口负责。 */
export function createD1Database(database: Pick<D1Database, 'prepare'>): RuntimeDatabase {
  // SQLite 没有独立布尔类型，绑定时使用 0/1；SQL 和其他参数保持原样。
  function prepare(sql: string, parameters: readonly DatabaseValue[] = []) {
    return database.prepare(sql).bind(...parameters.map((value) => typeof value === 'boolean' ? Number(value) : value))
  }
  return {
    async query<T>(sql: string, parameters?: readonly DatabaseValue[]) {
      const result = await prepare(sql, parameters).all<T>()
      return result.results
    },
    async first<T>(sql: string, parameters?: readonly DatabaseValue[]) {
      return prepare(sql, parameters).first<T>()
    },
    async execute(sql: string, parameters?: readonly DatabaseValue[]) {
      const result = await prepare(sql, parameters).run()
      return { changes: result.meta.changes }
    },
  }
}
