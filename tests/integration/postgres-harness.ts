import { randomUUID } from 'node:crypto'
import { Client, Pool } from 'pg'
import { integrationTargets } from '../../vitest.integration.config'

/** 为集成用例提供独立 schema 和可明确关闭的真实连接。 */
export async function createPostgresHarness(env: Record<string, string | undefined> = process.env) {
  const { databaseUrl: connectionString } = integrationTargets(env)
  const schema = `shrimpreel_test_${randomUUID().replaceAll('-', '')}`
  const control = new Client({ connectionString, connectionTimeoutMillis: 3000 })
  let pool: Pool | undefined
  try {
    await control.connect()
    await control.query(`CREATE SCHEMA "${schema}"`)
    pool = new Pool({ connectionString, connectionTimeoutMillis: 3000, options: `-c search_path=${schema}` })
  } catch (error) {
    await control.end()
    throw error
  }
  const connections = pool
  let closing: Promise<void> | undefined
  return {
    pool: connections,
    schema,
    /** 先关闭用例连接，再清理本次创建的 schema；重复关闭复用同一结果。 */
    close() {
      closing ??= (async () => {
        try {
          await connections.end()
          await control.query(`DROP SCHEMA "${schema}" CASCADE`)
        } finally {
          await control.end()
        }
      })()
      return closing
    },
  }
}
