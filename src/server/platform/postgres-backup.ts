import { createPostgresDatabase } from './database/postgres'
import { postgresErrorLogValue } from '../postgres-diagnostics'
import { createReadStream } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { PoolClient } from 'pg'
import type { BackupSummary } from '../backup'
import type { StorageCapability } from './contracts'
import type { ObjectListCapability } from './storage'
import { dumpPostgresSnapshot, type PostgresDumpConnection } from './postgres-dump'

export const POSTGRES_BACKUP_PREFIX = 'backups/postgres/'
const RETENTION_DAYS = 30
const identifier = (name: string) => `"${name.replaceAll('"', '""')}"`
const backupKey = (day: string) => `${POSTGRES_BACKUP_PREFIX}${day}.sql.gz`

/** 专用连接、dump与对象存储仅服务端持有；schema由宿主配置，绝不取HTTP输入。 */
export interface PostgresBackupDependencies {
  pool: { connect(): Promise<PoolClient> }
  connection: PostgresDumpConnection
  schema: string
  storage: StorageCapability & ObjectListCapability
}

/** 导出与统计共用只读快照；完整gzip文件准备好才发布对象。 */
export async function backupPostgres(deps: PostgresBackupDependencies, now = new Date()): Promise<BackupSummary> {
  const client = await deps.pool.connect()
  const database = createPostgresDatabase(client)
  let directory: string | undefined, transaction = false, failed = false, failure: unknown
  let summary: BackupSummary | undefined
  try {
    directory = await mkdtemp(join(tmpdir(), 'shrimpreel-pg-backup-'))
    const file = join(directory, 'dump.sql.gz')
    await database.execute('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    transaction = true
    const snapshot = await database.query<{ snapshot: string }>('SELECT pg_export_snapshot() AS snapshot')
    const tables = await database.query<{ name: string }>(`SELECT tablename AS name FROM pg_tables WHERE schemaname=$1 ORDER BY tablename`, [deps.schema])
    let rows = 0
    for (const table of tables) {
      // 会话仅结构，原生dump与计数都排除其内容。
      if (table.name === 'sessions') continue
      const count = await database.query<{ count: string }>(`SELECT count(*)::text AS count FROM ${identifier(deps.schema)}.${identifier(table.name)}`)
      const value = Number(count[0]!.count)
      if (!Number.isSafeInteger(value) || !Number.isSafeInteger(rows + value)) throw new Error('Backup row count exceeds safe integer')
      rows += value
    }
    // 持有导出快照事务，直到pg_dump和gzip子流水线均成功。
    await dumpPostgresSnapshot(deps.connection, deps.schema, snapshot[0]!.snapshot, file)
    await database.execute('COMMIT')
    transaction = false
    const bytes = (await stat(file)).size
    const key = backupKey(now.toISOString().slice(0, 10))
    const stream = createReadStream(file)
    // Node与DOM声明不同，运行时同为WHATWG字节流；转换仅限此适配边界。
    const body = Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>
    try { await deps.storage.put(key, body, 'application/gzip') }
    finally { stream.destroy() }
    const cutoff = backupKey(new Date(now.getTime() - RETENTION_DAYS * 86400_000).toISOString().slice(0, 10))
    const deleted: string[] = []
    let cursor: string | undefined
    do {
      const page = await deps.storage.list({ prefix: POSTGRES_BACKUP_PREFIX, cursor, limit: 90 })
      // 仅删除本能力格式内的旧日期，不跨前缀删除无关对象。
      for (const candidate of page.keys) if (/^backups\/postgres\/\d{4}-\d{2}-\d{2}\.sql\.gz$/.test(candidate) && candidate < cutoff) {
        await deps.storage.delete(candidate)
        deleted.push(candidate)
      }
      cursor = page.nextCursor ?? undefined
    } while (cursor)
    summary = { key, tables: tables.length, rows, bytes, deleted }
  } catch (error) { failed = true; failure = error }
  // 清理失败不得覆盖原驱动Error对象与stack；被主错误或更早清理错误抑制时仍逐项记录。
  let cleanupFailure: unknown, cleanupFailed = false
  try { if (transaction) await database.execute('ROLLBACK') }
  catch (error) {
    if (failed) console.error('PostgreSQL backup rollback failed', postgresErrorLogValue(error))
    cleanupFailure = error; cleanupFailed = true
  }
  finally {
    try { client.release(transaction || cleanupFailed) }
    catch (error) {
      if (failed || cleanupFailed) console.error('PostgreSQL backup release failed', error)
      if (!cleanupFailed) { cleanupFailure = error; cleanupFailed = true }
    }
    try { if (directory) await rm(directory, { recursive: true, force: true }) }
    catch (error) {
      if (failed || cleanupFailed) console.error('PostgreSQL backup temporary cleanup failed', error)
      if (!cleanupFailed) { cleanupFailure = error; cleanupFailed = true }
    }
  }
  if (failed) throw failure
  if (cleanupFailed) throw cleanupFailure
  if (!summary) throw new Error('Backup did not produce summary')
  return summary
}
