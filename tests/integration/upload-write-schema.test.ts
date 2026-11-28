import { DatabaseSync } from 'node:sqlite'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { migratePostgres } from '../../scripts/migrate-postgres.ts'
import { createD1Database } from '../../src/server/platform/database/d1'
import { createPostgresDatabase } from '../../src/server/platform/database/postgres'
import type { RuntimeDatabase } from '../../src/server/platform/database/contracts'
import { d1Shim, migrate } from '../unit/d1-sqlite'
import { createBusinessHarness } from './business-harness'
import { createPostgresHarness } from './postgres-harness'

const migration = 'migrations/0027_upload_write_state.sql', pgMigration = '0011_upload_write_state.sql'
const seed = `INSERT INTO users(id,email,created_at) VALUES ('owner','owner@example.com','2026');
INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at,expired_at,sha256) VALUES
 ('active','owner','uploads/owner/active','image/png',123,'2026',NULL,NULL),
 ('expired','owner','uploads/owner/expired','image/jpeg',456,'2025','2026','original-hash')`
const rows = (database: RuntimeDatabase) => database.query<Record<string,unknown>>('SELECT * FROM uploads ORDER BY id')
/** 原全行字段逐一保留；不提供新列的可信写入必须仍默认ready。 */
async function verifyRows(database: RuntimeDatabase, before: Record<string,unknown>[]) {
  expect(await rows(database)).toEqual(before.map(row => ({ ...row,write_state: 'ready' })))
  await database.execute("INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at) VALUES ('seed','owner','seed/input','image/webp',7,'trusted-seed')")
  expect(await database.first("SELECT * FROM uploads WHERE id='seed'")).toEqual({ id: 'seed',user_id: 'owner',r2_key: 'seed/input',content_type: 'image/webp',size_bytes: 7,created_at: 'trusted-seed',expired_at: null,sha256: null,write_state: 'ready' })
}
/** 非法值来自真实CHECK/NOT NULL，失败不改旧行且后续连接可正常使用。 */
async function verifyConstraints(database: RuntimeDatabase) {
  await database.execute("INSERT INTO users(id,email,created_at) VALUES ('owner','owner@example.com','2026')")
  await database.execute("INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at,write_state) VALUES ('pending','owner','pending-key','image/png',1,'2026','pending')")
  expect(await database.first("SELECT write_state FROM uploads WHERE id='pending'")).toEqual({ write_state: 'pending' })
  for (const value of ["'unknown'","''","'READY'",'NULL']) {
    const before = await rows(database)
    const error: unknown = await database.execute(`UPDATE uploads SET write_state=${value} WHERE id='pending'`).catch((error: unknown) => error)
    expect(error).toBeInstanceOf(Error); expect((error as Error).stack).toBeTruthy()
    expect((error as Error).message).toMatch(value === 'NULL' ? /NOT NULL|null value/i : /uploads_write_state_check/)
    expect(await rows(database)).toEqual(before)
  }
  await database.execute("UPDATE uploads SET write_state='ready' WHERE id='pending'")
  const before = await rows(database)
  await expect(database.execute("INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at,write_state) VALUES ('invalid','owner','bad','image/png',1,'2026','unknown')")).rejects.toThrow(/uploads_write_state_check/)
  expect(await rows(database)).toEqual(before)
  await database.execute("UPDATE uploads SET write_state='pending' WHERE id='pending'")
  expect(await database.first("SELECT write_state FROM uploads WHERE id='pending'")).toEqual({ write_state: 'pending' })
}
for (const backend of ['d1','postgres'] as const) describe(`${backend}上传写入资格fresh schema`, () => {
  it('TEXT非空默认ready；既有字段/NULL及省略新字段的可信种子全行保持', async () => {
    const h = await createBusinessHarness(backend)
    try {
      if (h.d1) expect((await h.database.query<{ name: string }>('PRAGMA table_info(uploads)')).find(row => row.name === 'write_state')).toMatchObject({ type: 'TEXT',notnull: 1,dflt_value: "'ready'" })
      else expect(await h.database.first("SELECT data_type,is_nullable,column_default FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='uploads' AND column_name='write_state'"))
        .toEqual({ data_type: 'text',is_nullable: 'NO',column_default: "'ready'::text" })
      for (const statement of seed.split(';')) await h.database.execute(statement)
      const before = (await rows(h.database)).map(({ write_state: _state,...row }) => row)
      await verifyRows(h.database,before)
    } finally { await h.close() }
  })
  it('显式pending/ready均可写，非法及NULL真实拒绝且失败后连接可用', async () => {
    const h = await createBusinessHarness(backend)
    try { await verifyConstraints(h.database) } finally { await h.close() }
  })
})
it('SQLite真实旧schema增量升级保留完整旧行和索引；重复SQL不能静默覆盖状态', async () => {
  const sqlite = new DatabaseSync(':memory:')
  try {
    migrate(sqlite,1,26); sqlite.exec(seed)
    const database = createD1Database(d1Shim(sqlite) as unknown as D1Database), before = await rows(database)
    const indexes = await database.query('PRAGMA index_list(uploads)')
    expect(before).toHaveLength(2); expect(before[0]).not.toHaveProperty('write_state')
    const sql = await readFile(migration,'utf8'); sqlite.exec(sql)
    await verifyRows(database,before); expect(await database.query('PRAGMA index_list(uploads)')).toEqual(indexes)
    await database.execute("UPDATE uploads SET write_state='pending' WHERE id='active'")
    expect(() => sqlite.exec(sql)).toThrow(/duplicate column/i)
    expect(await database.first("SELECT write_state FROM uploads WHERE id='active'")).toEqual({ write_state: 'pending' })
  } finally { sqlite.close() }
})
it('PG真实runner只升级本叶，保留完整行/索引；重跑跳过且不重置pending', async () => {
  const h = await createPostgresHarness(), root = '.tmp/static-frontend-vps-api/S36.1.4.1'
  await mkdir(root,{ recursive: true })
  const directory = await mkdtemp(join(root,'old-migrations-')), client = await h.pool.connect()
  try {
    // 旧目录锁定前十份迁移，未来新增文件不改变本叶升级验证范围。
    for (const file of (await readdir('migrations/postgres')).filter(file => /^\d{4}_.*\.sql$/.test(file) && Number(file.slice(0,4)) <= 10)) await copyFile(join('migrations/postgres',file),join(directory,file))
    await migratePostgres(client,directory); await client.query(seed)
    const database = createPostgresDatabase(client), before = await rows(database)
    const indexSql = "SELECT indexname,indexdef FROM pg_indexes WHERE schemaname=current_schema() AND tablename='uploads' ORDER BY indexname", indexes = await database.query(indexSql)
    expect(before).toHaveLength(2); expect(before[0]).not.toHaveProperty('write_state')
    await copyFile(join('migrations/postgres',pgMigration),join(directory,pgMigration))
    expect(await migratePostgres(client,directory)).toEqual([pgMigration]); await verifyRows(database,before)
    expect(await database.query(indexSql)).toEqual(indexes)
    await database.execute("UPDATE uploads SET write_state='pending' WHERE id='active'")
    expect(await migratePostgres(client,directory)).toEqual([])
    expect(await database.first("SELECT write_state FROM uploads WHERE id='active'")).toEqual({ write_state: 'pending' })
  } finally { client.release(); try { await h.close() } finally { await rm(directory,{ recursive: true,force: true }) } }
})
