import { mkdtemp, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'
import { Client } from 'pg'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { restorePostgres } from '../../scripts/restore-postgres.ts'
import { backupPostgres } from '../../src/server/platform/postgres-backup'
import { createBusinessHarness } from './business-harness'
import { backupConnection, createRestoreHarness } from './postgres-restore-harness'

/** 随机独立新库与原生libpq服务文件；绝不把已有数据库当恢复目标。 */
async function fixture() {
  const h = await createBusinessHarness('postgres')
  let target: Awaited<ReturnType<typeof createRestoreHarness>> | undefined, database: Client | undefined
  const close = async () => {
    try { await database?.end() } finally { try { await target?.close() } finally { await h.close() } }
  }
  try {
    target = await createRestoreHarness()
    const root = await mkdtemp(resolve('.tmp/static-frontend-vps-api/restore-command-'))
    const connection = backupConnection(), serviceFile = resolve(root, 'pg_service.conf'), file = resolve(root, 'backup.sql.gz')
    const fields = { host: connection.host, port: connection.port, dbname: connection.database,
      user: connection.user, password: connection.password, sslmode: connection.sslmode }
    await writeFile(serviceFile, '[restore]\n' + Object.entries(fields).map(([key, value]) => `${key}=${value}`).join('\n') + '\n', { mode: 0o600 })
    database = new Client({ ...connection, database: target.name }); await database.connect()
    const input = { file, service: 'restore', serviceFile, database: target.name, workDirectory: root }
    return { h, database, root, input, close }
  } catch (error) {
    try { await close() } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Restore fixture setup and cleanup failed', { cause: cleanupError })
    }
    throw error
  }
}
const header = '--\n-- PostgreSQL database dump\n--\n'
it('非空目标在默认计划阶段就被拒绝，已有业务行不变化', async () => {
  const f = await fixture()
  try {
    await f.database.query('CREATE TABLE business(id TEXT); INSERT INTO business VALUES (\'keep\')')
    await writeFile(f.input.file, gzipSync(header + 'CREATE TABLE restored(id TEXT);'))
    await expect(restorePostgres(f.input)).rejects.toThrow('not empty')
    expect((await f.database.query('SELECT * FROM business')).rows).toEqual([{ id: 'keep' }])
  } finally { await f.close() }
})
it('真实项目pg_dump默认无写，显式apply后恢复三账，D1与失败SQL拒绝且回滚', async () => {
  const f = await fixture()
  try {
    await f.h.seed({ userId: 'owner', orderId: 'order', generationId: 'generation' })
    const objects = new Map<string, Uint8Array>()
    await backupPostgres({ pool: f.h.pool!, schema: f.h.schema!, connection: backupConnection(), storage: {
      get: async () => null,
      put: async (key, body) => { objects.set(key, new Uint8Array(await new Response(body).arrayBuffer())) },
      delete: async key => { objects.delete(key) }, list: async () => ({ keys: [], nextCursor: null }),
    } }, new Date('2035-06-30'))
    const dump = [...objects.values()][0]!
    expect(gunzipSync(dump).toString()).toContain('PostgreSQL database dump')
    await writeFile(f.input.file, dump)
    expect(await restorePostgres(f.input)).toEqual({ database: f.input.database, applied: false })
    const cli = await promisify(execFile)(process.execPath, ['scripts/restore-postgres.ts', '--file', f.input.file,
      '--service', f.input.service, '--service-file', f.input.serviceFile, '--database', f.input.database], { timeout: 15_000 })
    expect(cli.stdout).toContain('applied: false')
    expect((await f.database.query('SELECT count(*) AS n FROM pg_tables WHERE schemaname=$1', [f.h.schema!])).rows[0].n).toBe('0')
    expect(await restorePostgres({ ...f.input, apply: true })).toEqual({ database: f.input.database, applied: true })
    for (const table of ['users', 'credit_ledger', 'credit_grants']) {
      expect((await f.database.query(`SELECT * FROM "${f.h.schema!}".${table} ORDER BY id`)).rows)
        .toEqual(await f.h.database.query(`SELECT * FROM ${table} ORDER BY id`))
    }
    await f.database.query(`DROP SCHEMA "${f.h.schema!}" CASCADE`)
    await writeFile(f.input.file, gzipSync('-- D1 backup 2035-06-30\nCREATE TABLE nope(id TEXT);'))
    await expect(restorePostgres({ ...f.input, apply: true })).rejects.toThrow('Not a PostgreSQL')
    await writeFile(f.input.file, gzipSync(header + 'CREATE TABLE partial(id TEXT); SELECT * FROM missing_restore_relation;'))
    await expect(restorePostgres({ ...f.input, apply: true })).rejects.toMatchObject({
      message: 'PostgreSQL restore command failed', cause: { sqlState: '42P01' },
    })
    expect((await f.database.query("SELECT to_regclass('public.partial') AS relation")).rows).toEqual([{ relation: null }])
  } finally { await f.close() }
})
it('系统库和缺失目标在真实CLI读取任何文件或连接前拒绝', async () => {
  const base = ['scripts/restore-postgres.ts', '--file', 'missing.gz', '--service', 'restore', '--service-file', '/missing-service']
  for (const extra of [[], ['--database', 'postgres']]) {
    await expect(promisify(execFile)(process.execPath, [...base, ...extra], { timeout: 5000 }))
      .rejects.toThrow('Explicit new target database required')
  }
  await expect(promisify(execFile)(process.execPath, [...base, '--database', 'new_restore_fixture', 'toString', 'ignored'], { timeout: 5000 }))
    .rejects.toThrow('Invalid PostgreSQL restore arguments')
})
