import type { QueryResult } from 'pg'
import type { DatabaseValue } from '../contracts'
import type { RuntimeDatabase } from './contracts'
import { capturePostgresFailure, postgresFailureDetails } from '../../postgres-diagnostics'

/** 池和专用连接共用读写适配；连接生命周期由装配入口或事务边界管理。 */
export interface PostgresConnection {
  query(sql: string, parameters?: unknown[]): Promise<QueryResult>
}

/** SQL 必须使用 PostgreSQL 方言；只转换现有整数标记和二进制绑定值。 */
export function createPostgresDatabase(connection: PostgresConnection): RuntimeDatabase {
  async function query(sql: string, parameters: readonly DatabaseValue[] = []) {
    const bindings = parameters.map((value) => {
      if (typeof value === 'boolean') return Number(value)
      return value instanceof Uint8Array ? Buffer.from(value) : value
    })
    // 错误示范：pool.query 的调用总耗时包含取连接等待，不能当成 SQL 执行耗时。
    const startedAt = performance.now()
    try {
      return await connection.query(sql, bindings)
    } catch (error) {
      // 连接池已采集诊断的取连接失败会经 pool.query 原样返回。
      if (!postgresFailureDetails(error)) capturePostgresFailure(error, 'query', startedAt)
      throw error
    }
  }
  return {
    async query<T>(sql: string, parameters?: readonly DatabaseValue[]) {
      return (await query(sql, parameters)).rows as T[]
    },
    async first<T>(sql: string, parameters?: readonly DatabaseValue[]) {
      return (await query(sql, parameters)).rows[0] as T | undefined ?? null
    },
    async execute(sql: string, parameters?: readonly DatabaseValue[]) {
      return { changes: (await query(sql, parameters)).rowCount ?? 0 }
    },
  }
}
