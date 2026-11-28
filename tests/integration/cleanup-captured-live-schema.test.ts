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

const migration = 'migrations/0029_cleanup_captured_live.sql', pgMigration = '0013_cleanup_captured_live.sql'
const seed = `INSERT INTO users(id,email,created_at) VALUES ('owner','owner@example.com','2035');
INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at,sha256) VALUES ('upload','owner','uploads/原图','image/png',8,'2035',NULL);
INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,provider,created_at,updated_at)
 VALUES ('generation','owner','style','short',5,0,'upload','mock','2035','2035');
INSERT INTO takedown_requests(id,reporter_name,reporter_email,content_ref,generation_id,reason,due_at,created_at)
 VALUES ('report','举报人','reporter@example.com','ref','generation','copyright','2036','2035')`

/** 真实旧行包含三阶段操作、NULL与完整快照；无来源外键不等于可以猜历史分类。 */
async function createPlans(db: RuntimeDatabase, backend: 'd1' | 'postgres') {
  for (const sql of seed.split(';')) await db.execute(sql)
  for (const status of ['reserved', 'prepared', 'completed']) {
    await db.execute(`INSERT INTO media_cleanup_operations(id,kind,status,created_at,source_id,action,admin_id,
      resolution_note,source_upload_id,source_user_id,source_r2_key,source_sha256,sha256,prepared_at,completed_at)
      VALUES ('${status}','takedown','${status}','2035','generation','remove','admin',${backend === 'd1' ? '?' : '$1'},'upload','owner','uploads/原图',NULL,NULL,'prepared','completed')`,
    ["原说明'😀"])
    await db.execute(`INSERT INTO media_cleanup_targets(operation_id,kind,target_id,user_id,r2_key,poster_key,refund_required,notify_owner)
      VALUES ('${status}','generation','generation','owner','outputs/原片',NULL,1,1)`)
    await db.execute(`INSERT INTO media_cleanup_targets(operation_id,kind,target_id,user_id,r2_key)
      VALUES ('${status}','upload','upload','owner',NULL)`)
  }
  await db.execute("UPDATE media_gc_state SET cursor='live-cursor',revision=7 WHERE prefix='outputs/'")
}

/** 全表快照固定复合主键排序；迁移只允许目标新增NULL列。 */
async function snapshot(db: RuntimeDatabase) {
  const rows: Record<string, Record<string, unknown>[]> = {}
  for (const table of ['users', 'uploads', 'generations', 'takedown_requests', 'media_cleanup_operations', 'media_cleanup_targets', 'media_gc_state']) {
    const order = table === 'media_cleanup_targets' ? 'operation_id,kind,target_id' : '1'
    rows[table] = await db.query(`SELECT * FROM ${table} ORDER BY ${order}`)
  }
  return rows
}

/** DEFAULT NULL诚实保留未知；显式0/1/NULL可写，非法整数必须触发命名CHECK。 */
async function verifyValues(db: RuntimeDatabase) {
  const before = await snapshot(db)
  expect(before.media_cleanup_targets.every(row => row.captured_live === null)).toBe(true)
  for (const value of [0, 1, null]) {
    await db.execute(`UPDATE media_cleanup_targets SET captured_live=${value === null ? 'NULL' : value}
      WHERE operation_id='reserved' AND kind='generation'`)
    expect(await db.first("SELECT captured_live FROM media_cleanup_targets WHERE operation_id='reserved' AND kind='generation'"))
      .toEqual({ captured_live: value })
  }
  for (const value of [2, -1]) {
    const stable = await snapshot(db)
    const error: unknown = await db.execute(`UPDATE media_cleanup_targets SET captured_live=${value}
      WHERE operation_id='prepared'`).catch((error: unknown) => error)
    expect(error).toBeInstanceOf(Error)
    expect(String(error)).toContain('media_cleanup_captured_live_check')
    expect((error as Error).stack).toBeTruthy()
    expect(await snapshot(db)).toEqual(stable)
  }
  await db.execute("UPDATE media_cleanup_targets SET captured_live=0 WHERE operation_id='reserved'")
  await db.execute("UPDATE media_cleanup_targets SET captured_live=1 WHERE operation_id='prepared'")
}

for (const backend of ['d1', 'postgres'] as const) describe(`${backend}目标来源fresh schema`, () => {
  it('全迁移默认未知、完整旧字段保持，显式NULL/0/1与命名CHECK', async () => {
    const h = await createBusinessHarness(backend)
    try {
      if (h.d1) {
        expect((await h.database.query<{ name: string }>('PRAGMA table_info(media_cleanup_targets)'))
          .find(row => row.name === 'captured_live')).toMatchObject({ type: 'INTEGER', notnull: 0, dflt_value: 'NULL' })
      } else {
        expect(await h.database.first(`SELECT data_type,is_nullable FROM information_schema.columns
          WHERE table_schema=current_schema() AND table_name='media_cleanup_targets' AND column_name='captured_live'`))
          .toEqual({ data_type: 'integer', is_nullable: 'YES' })
      }
      await createPlans(h.database, backend)
      await verifyValues(h.database)
    } finally { await h.close() }
  })
})

it('SQLite真实0028升级只加NULL，非法CHECK不改行，重复ALTER不重置分类', async () => {
  const sqlite = new DatabaseSync(':memory:')
  try {
    migrate(sqlite, 1, 28)
    const db = createD1Database(d1Shim(sqlite) as unknown as D1Database)
    await createPlans(db, 'd1')
    const before = await snapshot(db)
    expect(before.media_cleanup_targets[0]).not.toHaveProperty('captured_live')
    const sql = await readFile(migration, 'utf8')
    sqlite.exec(sql)
    expect(await snapshot(db)).toEqual({ ...before,
      media_cleanup_targets: before.media_cleanup_targets.map(row => ({ ...row, captured_live: null })),
    })
    await verifyValues(db)
    const stable = await snapshot(db)
    expect(() => sqlite.exec(sql)).toThrow(/duplicate column/i)
    expect(await snapshot(db)).toEqual(stable)
  } finally { sqlite.close() }
})

it('PG真实0012目录升级与runner重放保原字段、NULL历史和持久0/1', async () => {
  const h = await createPostgresHarness(), root = '.tmp/static-frontend-vps-api/S36.1.4.18.1'
  await mkdir(root, { recursive: true })
  const directory = await mkdtemp(join(root, 'old-migrations-')), client = await h.pool.connect()
  try {
    for (const file of (await readdir('migrations/postgres')).filter(file => /^\d{4}_.*\.sql$/.test(file) && Number(file.slice(0, 4)) <= 12)) {
      await copyFile(join('migrations/postgres', file), join(directory, file))
    }
    await migratePostgres(client, directory)
    const db = createPostgresDatabase(client)
    await createPlans(db, 'postgres')
    const before = await snapshot(db)
    expect(before.media_cleanup_targets[0]).not.toHaveProperty('captured_live')
    await copyFile(join('migrations/postgres', pgMigration), join(directory, pgMigration))
    expect(await migratePostgres(client, directory)).toEqual([pgMigration])
    expect(await snapshot(db)).toEqual({ ...before,
      media_cleanup_targets: before.media_cleanup_targets.map(row => ({ ...row, captured_live: null })),
    })
    await verifyValues(db)
    const stable = await snapshot(db)
    expect(await migratePostgres(client, directory)).toEqual([])
    expect(await snapshot(db)).toEqual(stable)
  } finally {
    client.release()
    try { await h.close() } finally { await rm(directory, { recursive: true, force: true }) }
  }
})
