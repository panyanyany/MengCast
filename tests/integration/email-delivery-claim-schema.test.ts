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

const sqliteMigration = 'migrations/0026_email_delivery_claim.sql', pgMigration = '0010_email_delivery_claim.sql'
const seed = `INSERT INTO email_outbox(id,dedupe_key,template,to_email,user_id,locale,params,status,attempts,next_attempt_at,provider_message_id,last_error,created_at,sent_at)
  VALUES ('pending','event:pending','welcome','p@example.com',NULL,'zh','{"raw":"中文"}','pending',2,'2027',NULL,NULL,'2026',NULL),
  ('sent','event:sent','welcome','s@example.com','old-user','en','{}','sent',1,'2026','provider-id',NULL,'2026','2026'),
  ('failed','event:failed','custom','f@example.com',NULL,'en','raw-params','failed',5,'2026',NULL,'original-error','2026',NULL),
  ('skipped','event:skipped','welcome','n@example.com',NULL,'en','{}','skipped',0,'2026',NULL,'email_not_configured','2026',NULL)`

/** 新列不创造领取身份；原状态、尝试次数、参数与所有NULL字段保持逐字段一致。 */
async function verifyRows(database: RuntimeDatabase, before: Record<string, unknown>[]) {
  expect(await database.query('SELECT * FROM email_outbox ORDER BY id')).toEqual(before.map(row => ({ ...row, delivery_claim: null })))
  await expect(database.execute("INSERT INTO email_outbox(id,dedupe_key,template,to_email,next_attempt_at,created_at) VALUES ('other','event:pending','welcome','x@example.com','2026','2026')")).rejects.toThrow()
  // 列只保存业务生成的不可复用身份，不添加唯一约束、随机默认值或自动领取副作用。
  await database.execute("UPDATE email_outbox SET delivery_claim='claim:opaque-identity' WHERE id='pending'")
  expect(await database.first("SELECT delivery_claim,status,attempts FROM email_outbox WHERE id='pending'")).toEqual({ delivery_claim: 'claim:opaque-identity', status: 'pending', attempts: 2 })
  await database.execute("UPDATE email_outbox SET delivery_claim=NULL WHERE id='pending'")
  expect(await database.query('SELECT * FROM email_outbox ORDER BY id')).toEqual(before.map(row => ({ ...row, delivery_claim: null })))
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}邮件领取身份fresh schema`, () => {
  it('TEXT可空无默认假领取；四种状态和既有去重完整保留', async () => {
    const h = await createBusinessHarness(backend)
    try {
      if (h.d1) {
        const columns = await h.database.query<{ name: string; type: string; notnull: number; dflt_value: unknown }>('PRAGMA table_info(email_outbox)')
        expect(columns.find(column => column.name === 'delivery_claim')).toMatchObject({ type: 'TEXT', notnull: 0, dflt_value: null })
      } else expect(await h.database.first("SELECT data_type,is_nullable,column_default FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='email_outbox' AND column_name='delivery_claim'"))
        .toEqual({ data_type: 'text', is_nullable: 'YES', column_default: null })
      await h.database.execute(seed)
      const rows = await h.database.query<Record<string, unknown>>('SELECT * FROM email_outbox ORDER BY id')
      expect(rows.map(row => row.delivery_claim)).toEqual([null, null, null, null])
      const before = rows.map(({ delivery_claim: _claim, ...row }) => row)
      await verifyRows(h.database, before)
    } finally { await h.close() }
  })
})
it('SQLite旧schema真实升级保留完整旧行和NULL，不修改已发布迁移', async () => {
  const sqlite = new DatabaseSync(':memory:')
  try {
    migrate(sqlite, 1, 25)
    const database = createD1Database(d1Shim(sqlite) as unknown as D1Database)
    await database.execute(seed)
    const before = await database.query<Record<string, unknown>>('SELECT * FROM email_outbox ORDER BY id')
    expect(before).toHaveLength(4); expect(before[0]).not.toHaveProperty('delivery_claim')
    sqlite.exec(await readFile(sqliteMigration, 'utf8'))
    await verifyRows(database, before)
  } finally { sqlite.close() }
})
it('PG真实runner升级保留完整旧行，重跑跳过且已写领取身份不重置', async () => {
  const h = await createPostgresHarness(), root = '.tmp/static-frontend-vps-api/S35.1.2'
  await mkdir(root, { recursive: true })
  const directory = await mkdtemp(join(root, 'old-migrations-')), client = await h.pool.connect()
  try {
    // 精确复制前九份已发布迁移，未来新增文件不影响本叶升级和重跑范围。
    for (const file of (await readdir('migrations/postgres')).filter(file => /^000[1-9]_.*\.sql$/.test(file)))
      await copyFile(join('migrations/postgres', file), join(directory, file))
    await migratePostgres(client, directory)
    const database = createPostgresDatabase(client)
    await database.execute(seed)
    const before = await database.query<Record<string, unknown>>('SELECT * FROM email_outbox ORDER BY id')
    expect(before).toHaveLength(4); expect(before[0]).not.toHaveProperty('delivery_claim')
    await copyFile(join('migrations/postgres', pgMigration), join(directory, pgMigration))
    expect(await migratePostgres(client, directory)).toEqual([pgMigration])
    await verifyRows(database, before)
    await database.execute("UPDATE email_outbox SET delivery_claim='live-claim' WHERE id='pending'")
    expect(await migratePostgres(client, directory)).toEqual([])
    expect(await database.first("SELECT delivery_claim FROM email_outbox WHERE id='pending'")).toEqual({ delivery_claim: 'live-claim' })
  } finally {
    client.release()
    try { await h.close() } finally { await rm(directory, { recursive: true, force: true }) }
  }
})
