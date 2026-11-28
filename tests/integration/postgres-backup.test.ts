import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import type { PoolClient } from 'pg'
import { expect, it } from 'vitest'
import { backupPostgres, POSTGRES_BACKUP_PREFIX } from '../../src/server/platform/postgres-backup'
import type { PostgresBackupDependencies } from '../../src/server/platform/postgres-backup'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { sha256Hex } from '../../src/server/util'
import { createBusinessHarness } from './business-harness'
import { backupConnection, createRestoreHarness } from './postgres-restore-harness'

/** 明确存储能力边界，消费真实gzip流；不冒远端R2联调。 */
function storage() {
  const objects = new Map<string, Uint8Array>(), deleted: string[] = []
  let puts = 0
  const capability: PostgresBackupDependencies['storage'] = {
    async get(key) { const body = objects.get(key); return body ? { body: new Blob([new Uint8Array(body)]).stream(), size: body.byteLength, contentType: 'application/gzip' } : null },
    async put(key, body) { puts++; objects.set(key, new Uint8Array(await new Response(body).arrayBuffer())) },
    async delete(key) { deleted.push(key); objects.delete(key) },
    async list({ prefix, cursor, limit }) {
      const keys = [...objects.keys()].filter(key => key.startsWith(prefix)).sort()
      const start = cursor ? keys.findIndex(key => key > cursor) : 0
      const page = start < 0 ? [] : keys.slice(start, start + limit)
      return { keys: page, nextCursor: page.length === limit ? page.at(-1)! : null }
    },
  }
  return { capability, objects, deleted, puts: () => puts }
}
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`
/** 全表完整行按稳定序列化排序，sessions唯一规则明确来自备份合同。 */
async function snapshot(client: Pick<PoolClient, 'query'>, schema: string): Promise<Record<string, Record<string, unknown>[]>> {
  const tables = await client.query<{ name: string }>('SELECT tablename AS name FROM pg_tables WHERE schemaname=$1 ORDER BY tablename', [schema])
  const result: Record<string, Record<string, unknown>[]> = {}
  for (const table of tables.rows) {
    const rows = await client.query<Record<string, unknown>>(`SELECT * FROM ${quote(schema)}.${quote(table.name)}`)
    result[table.name] = rows.rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  }
  return result
}

it('真实pg_dump16同一快照统计、并发账务后独立库恢复，sessions只结构且完整三账一致', async () => {
  const h = await createBusinessHarness('postgres'), store = storage()
  let restore: Awaited<ReturnType<typeof createRestoreHarness>>
  try { restore = await createRestoreHarness() } catch (error) { await h.close(); throw error }
  let resume!: () => void, reached!: () => void
  const gate = new Promise<void>(resolve => { resume = resolve }), arrived = new Promise<void>(resolve => { reached = resolve })
  let task: Promise<Awaited<ReturnType<typeof backupPostgres>>> | undefined
  try {
    await h.seed({ userId: 'owner', orderId: 'order', generationId: 'generation' })
    await postPostgresLedger(h.pool!, { userId: 'owner', delta: 20, reason: 'purchase', idempotencyKey: 'seed-purchase' })
    await createPostgresSessionStore(h.pool!).create({ id: await sha256Hex('sid'), userId: 'owner', expiresAt: '2099', createdAt: '2026', userAgent: null, ip: null })
    const expected = await snapshot(h.pool!, h.schema!)
    expect(expected.sessions).toHaveLength(1)
    const pool = { async connect(): Promise<PoolClient> {
      const client = await h.pool!.connect()
      return new Proxy(client, { get(target, key) {
        if (key === 'query') return async (sql: string, parameters?: unknown[]) => {
          const result = await target.query(sql, parameters)
          if (sql.includes('pg_export_snapshot')) { reached(); await gate }
          return result
        }
        const value = Reflect.get(target, key)
        return typeof value === 'function' ? value.bind(target) : value
      } })
    } }
    task = backupPostgres({ pool, connection: backupConnection(), schema: h.schema!, storage: store.capability }, new Date('2035-06-30'))
    await Promise.race([arrived, task.then(() => { throw new Error('Backup completed before snapshot gate') })])
    await postPostgresLedger(h.pool!, { userId: 'owner', delta: 7, reason: 'purchase', idempotencyKey: 'after-snapshot' })
    resume()
    const summary = await task
    expect(summary).toMatchObject({ key: `${POSTGRES_BACKUP_PREFIX}2035-06-30.sql.gz`, tables: Object.keys(expected).length,
      rows: Object.entries(expected).reduce((sum, [table, rows]) => sum + (table === 'sessions' ? 0 : rows.length), 0), deleted: [] })
    const gzip = store.objects.get(summary.key)!
    expect(summary.bytes).toBe(gzip.byteLength); expect(store.puts()).toBe(1)
    const restored = await restore.restore(gzip)
    expect(await snapshot(restored, h.schema!)).toEqual({ ...expected, sessions: [] })
    expect((await restored.query(`SELECT credits FROM ${quote(h.schema!)}.users WHERE id='owner'`)).rows).toEqual([{ credits: 20 }])
    expect(await h.read({ userId: 'owner', orderId: 'order', generationId: 'generation' })).toMatchObject({ balance: 27, ledger: 27, grants: 27 })
    const sessionShape = await restored.query('SELECT count(*)::int AS columns FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2', [h.schema, 'sessions'])
    expect(sessionShape.rows[0].columns).toBeGreaterThan(0)
  } finally { resume(); if (task) await task.catch(() => {}); try { await restore.close() } finally { await h.close() } }
}, 30_000)

it('真实pg_dump失败无PUT，driver主错误不被ROLLBACK/release异常覆盖且临时文件清理', async () => {
  const h = await createBusinessHarness('postgres'), store = storage()
  const before = (await readdir(tmpdir())).filter(name => name.startsWith('shrimpreel-pg-backup-')).sort()
  let original: unknown
  try {
    const deps = { pool: h.pool!, connection: backupConnection(), schema: 'definitely_missing_backup_schema', storage: store.capability }
    await expect(backupPostgres(deps)).rejects.toThrow('PostgreSQL dump failed')
    expect(store.puts()).toBe(0)
    const pool = { async connect(): Promise<PoolClient> {
      const client = await h.pool!.connect()
      return new Proxy(client, { get(target, key) {
        if (key === 'query') return async (sql: string, parameters?: unknown[]) => {
          if (sql === 'COMMIT' || sql === 'ROLLBACK') {
            try { return await target.query('SELECT 1/0') }
            catch (error) { if (sql === 'COMMIT') original = error; throw error }
          }
          return target.query(sql, parameters)
        }
        if (key === 'release') return (discard: boolean) => { expect(discard).toBe(true); target.release(discard); throw new Error('release failed') }
        const value = Reflect.get(target, key)
        return typeof value === 'function' ? value.bind(target) : value
      } })
    } }
    let caught: unknown
    try { await backupPostgres({ ...deps, pool, schema: h.schema! }) } catch (error) { caught = error }
    expect(original).toBeInstanceOf(Error); expect(caught).toBe(original)
    expect((caught as Error).stack).toBe((original as Error).stack)
    expect(store.puts()).toBe(0); expect(store.objects.size).toBe(0)
    expect((await readdir(tmpdir())).filter(name => name.startsWith('shrimpreel-pg-backup-')).sort()).toEqual(before)
    expect((await h.pool!.query('SELECT 1 AS usable')).rows).toEqual([{ usable: 1 }])
  } finally { await h.close() }
}, 30_000)

it('发布成功后只清固定PG前缀30天前对象，隔离其他备份与媒体', async () => {
  const h = await createBusinessHarness('postgres'), store = storage()
  try {
    for (const key of ['backups/postgres/2035-05-30.sql.gz', 'backups/postgres/2035-05-31.sql.gz', 'backups/postgres/unknown', 'backups/d1/2000-01-01.sql.gz', 'uploads/keep', 'templates/keep']) store.objects.set(key, new Uint8Array([1]))
    const result = await backupPostgres({ pool: h.pool!, connection: backupConnection(), schema: h.schema!, storage: store.capability }, new Date('2035-06-30'))
    expect(result.deleted).toEqual(['backups/postgres/2035-05-30.sql.gz'])
    expect(store.deleted).toEqual(result.deleted)
    expect([...store.objects.keys()].sort()).toEqual(['backups/postgres/2035-05-31.sql.gz', 'backups/postgres/unknown', 'backups/d1/2000-01-01.sql.gz', 'uploads/keep', 'templates/keep', result.key].sort())
  } finally { await h.close() }
}, 30_000)

it('storage发布原错保留，未删除旧备份且源账务完整', async () => {
  const h = await createBusinessHarness('postgres'), store = storage()
  try {
    await h.seed({ userId: 'owner', orderId: 'order', generationId: 'generation' })
    await postPostgresLedger(h.pool!, { userId: 'owner', delta: 20, reason: 'purchase', idempotencyKey: 'seed-purchase' })
    const expected = await snapshot(h.pool!, h.schema!)
    const original = new Error('storage unavailable')
    const failing = { ...store.capability, async put() { throw original } }
    let caught: unknown
    try { await backupPostgres({ pool: h.pool!, connection: backupConnection(), schema: h.schema!, storage: failing }) } catch (error) { caught = error }
    expect(caught).toBe(original); expect((caught as Error).stack).toBe(original.stack)
    expect(store.deleted).toEqual([]); expect(store.objects.size).toBe(0)
    expect(await snapshot(h.pool!, h.schema!)).toEqual(expected)
    expect(await h.read({ userId: 'owner', orderId: 'order', generationId: 'generation' })).toMatchObject({ balance: 20, ledger: 20, grants: 20 })
  } finally { await h.close() }
}, 30_000)
