import type { Client, PoolClient } from 'pg'
import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const defaultDirectory = fileURLToPath(new URL('../migrations/postgres/', import.meta.url))

/** 使用调用者的专用连接迁移当前 schema；不隐式读取环境或借用业务连接池。 */
export async function migratePostgres(client: Client | PoolClient, directory: string = defaultDirectory): Promise<string[]> {
  const filenames = (await readdir(directory)).filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort()
  const migrations = await Promise.all(filenames.map(async (name) => {
    const sql = await readFile(resolve(directory, name), 'utf8')
    return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') }
  }))
  const applied = []
  // 会话锁覆盖登记和所有迁移，防止同一 schema 的两个启动进程重复执行。
  const { rows: [{ schema }] } = await client.query('SELECT current_schema() AS schema')
  if (!schema) throw new Error('PostgreSQL 迁移缺少目标 schema')
  const lock = `shrimpreel:migrations:${schema}`
  await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lock])
  let failed = false
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`)
    const { rows } = await client.query('SELECT name,checksum FROM schema_migrations ORDER BY name')
    for (const row of rows) {
      const migration = migrations.find((item) => item.name === row.name)
      if (!migration) throw new Error(`缺少已应用的 PostgreSQL 迁移：${row.name}`)
      if (migration.checksum !== row.checksum) throw new Error(`PostgreSQL 迁移校验和不一致：${row.name}`)
    }
    for (const migration of migrations) {
      if (rows.some((row) => row.name === migration.name)) continue
      await client.query('BEGIN')
      try {
        await client.query(migration.sql)
        await client.query('INSERT INTO schema_migrations(name,checksum) VALUES ($1,$2)', [migration.name, migration.checksum])
        await client.query('COMMIT')
        applied.push(migration.name)
      } catch (error) {
        // 回滚失败也不覆盖最初的 SQL 错误及其 PostgreSQL 协议字段。
        try { await client.query('ROLLBACK') } catch { /* 原始错误优先。 */ }
        throw error
      }
    }
    return applied
  } catch (error) {
    failed = true
    throw error
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lock]).catch((error) => {
      if (!failed) throw error
    })
  }
}
