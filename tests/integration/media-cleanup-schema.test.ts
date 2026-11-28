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

const migration = 'migrations/0028_media_cleanup.sql', pgMigration = '0012_media_cleanup.sql'
const seed = `INSERT INTO users(id,email,created_at) VALUES ('owner','owner@example.com','2026');
INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at) VALUES ('upload','owner','uploads/owner/image','image/png',8,'2026');
INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,provider,created_at,updated_at)
 VALUES ('generation','owner','style','short',5,0,'upload','mock','2026','2026');
INSERT INTO takedown_requests(id,reporter_name,reporter_email,reporter_user_id,content_ref,generation_id,reason,due_at,created_at)
 VALUES ('report','Reporter','reporter@example.com','owner','ref','generation','copyright','2027','2026')`
/** 全行比较旧业务数据，不能因增量迁移丢失NULL、状态或可信上传默认值。 */
async function businessRows(db: RuntimeDatabase) {
  const result = []
  for (const table of ['users','uploads','generations','takedown_requests']) result.push(await db.query(`SELECT * FROM ${table} ORDER BY id`))
  return result
}
/** 比较计划、目标和分页进度，约束失败或重跑迁移不能改动持久快照。 */
async function cleanupRows(db: RuntimeDatabase) {
  return { operations: await db.query('SELECT * FROM media_cleanup_operations ORDER BY id'),
    targets: await db.query('SELECT * FROM media_cleanup_targets ORDER BY operation_id,kind,target_id'),
    gc: await db.query('SELECT * FROM media_gc_state ORDER BY prefix') }
}
/** 默认值完整可读，source_id允许NULL以保存合法未定位举报驳回。 */
async function createPlan(db: RuntimeDatabase, version: 'current' | '0028' = 'current') {
  expect(await db.query('SELECT * FROM media_gc_state ORDER BY prefix')).toEqual([
    { prefix: 'outputs/',cursor: null,revision: 0 },{ prefix: 'uploads/',cursor: null,revision: 0 },
  ])
  await db.execute("INSERT INTO media_cleanup_operations(id,kind,created_at,source_id,report_id,action,admin_id,resolution_note) VALUES ('op','takedown','2026','generation','report','remove','admin','原说明')")
  expect(await db.first("SELECT * FROM media_cleanup_operations WHERE id='op'")).toEqual({
    id: 'op',kind: 'takedown',status: 'reserved',created_at: '2026',source_id: 'generation',report_id: 'report',action: 'remove',admin_id: 'admin',resolution_note: '原说明',
    source_upload_id: null,source_user_id: null,source_r2_key: null,source_sha256: null,source_upload_expired_at: null,sha256: null,prepared_at: null,completed_at: null,last_attempt_at: null,
  })
  await db.execute("INSERT INTO media_cleanup_operations(id,kind,created_at,action) VALUES ('unresolved','takedown','2026','reject')")
  expect(await db.first("SELECT source_id,report_id FROM media_cleanup_operations WHERE id='unresolved'")).toEqual({ source_id: null,report_id: null })
  await db.execute("INSERT INTO media_cleanup_targets(operation_id,kind,target_id,user_id,r2_key) VALUES ('op','generation','generation','owner','outputs/owner/video')")
  expect(await db.query('SELECT * FROM media_cleanup_targets')).toEqual([{ operation_id: 'op',kind: 'generation',target_id: 'generation',user_id: 'owner',r2_key: 'outputs/owner/video',poster_key: null,refund_required: 0,notify_owner: 0,...(version === 'current' ? { captured_live: null } : {}) }])
}
/** 真实约束失败后快照不变，并继续用同一能力查询，不能吞错误当成功。 */
async function rejects(db: RuntimeDatabase,sql: string,message: RegExp) {
  const before = await cleanupRows(db)
  const error: unknown = await db.execute(sql).catch((error: unknown) => error)
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toMatch(message)
  expect((error as Error).stack).toBeTruthy()
  expect(await cleanupRows(db)).toEqual(before)
}
for (const backend of ['d1','postgres'] as const) describe(`${backend}持久清理fresh schema`,() => {
  it('三表默认/可空来源/目标快照，删除业务来源仍保留计划与目标',async () => {
    const h = await createBusinessHarness(backend)
    try {
      for (const sql of seed.split(';')) await h.database.execute(sql)
      await createPlan(h.database)
      if (h.d1) expect((await h.database.query<{ name: string }>('PRAGMA index_info(idx_media_cleanup_pending)')).map(row => row.name)).toEqual(['status','last_attempt_at','created_at'])
      else expect(await h.database.first("SELECT indexdef FROM pg_indexes WHERE schemaname=current_schema() AND indexname='idx_media_cleanup_pending'"))
        .toEqual({ indexdef: expect.stringMatching(/\(status, last_attempt_at, created_at\)$/) })
      await h.database.execute("UPDATE media_cleanup_operations SET source_upload_id='upload',source_user_id='owner',source_r2_key='uploads/owner/image',source_sha256='hash',source_upload_expired_at='expired',sha256='hash',prepared_at='prepared',completed_at='completed',last_attempt_at='attempt'")
      const before = await cleanupRows(h.database)
      await h.database.execute("DELETE FROM takedown_requests WHERE id='report'")
      await h.database.execute("DELETE FROM users WHERE id='owner'")
      expect(await h.database.query('SELECT id FROM uploads')).toEqual([])
      expect(await h.database.query('SELECT id FROM generations')).toEqual([])
      expect(await cleanupRows(h.database)).toEqual(before)
    } finally { await h.close() }
  })
  for (const kind of ['revision','operation_delete'] as const) it(`分页修订与计划目标保持的真实约束：${kind}`,async () => {
    const h = await createBusinessHarness(backend)
    try {
      await createPlan(h.database)
      await rejects(h.database,kind === 'revision' ? 'UPDATE media_gc_state SET revision=-1' : "DELETE FROM media_cleanup_operations WHERE id='op'",
        kind === 'revision' ? /media_gc_revision_check/ : /FOREIGN KEY|foreign key/i)
    } finally { await h.close() }
  })
  it('命名CHECK/非空/唯一认领/复合PK/仅计划FK真实约束及连接恢复',async () => {
    const h = await createBusinessHarness(backend)
    try {
      await createPlan(h.database)
      for (const [sql,name] of [
        ["UPDATE media_cleanup_operations SET kind='bad'",/media_cleanup_operation_kind_check/],
        ["UPDATE media_cleanup_operations SET status='bad'",/media_cleanup_operation_status_check/],
        ["UPDATE media_cleanup_operations SET action='bad'",/media_cleanup_operation_action_check/],
        ["UPDATE media_cleanup_targets SET kind='bad'",/media_cleanup_target_kind_check/],
        ['UPDATE media_cleanup_targets SET refund_required=2',/media_cleanup_refund_required_check/],
        ['UPDATE media_cleanup_targets SET notify_owner=-1',/media_cleanup_notify_owner_check/],
        ["UPDATE media_gc_state SET prefix='other/'",/media_gc_prefix_check/],
        ['UPDATE media_gc_state SET revision=-1',/media_gc_revision_check/],
        ['UPDATE media_cleanup_operations SET kind=NULL',/NOT NULL|null value/i],
        ['UPDATE media_cleanup_targets SET user_id=NULL',/NOT NULL|null value/i],
        ['UPDATE media_gc_state SET revision=NULL',/NOT NULL|null value/i],
        ["INSERT INTO media_cleanup_operations(id,kind,created_at,report_id) VALUES ('duplicate','takedown','2026','report')",/UNIQUE|duplicate key/i],
        ["INSERT INTO media_cleanup_targets(operation_id,kind,target_id,user_id) VALUES ('op','generation','generation','owner')",/UNIQUE|duplicate key/i],
        ["INSERT INTO media_cleanup_targets(operation_id,kind,target_id,user_id) VALUES ('missing','upload','x','owner')",/FOREIGN KEY|foreign key/i],
        ["DELETE FROM media_cleanup_operations WHERE id='op'",/FOREIGN KEY|foreign key/i],
      ] as const) await rejects(h.database,sql,name)
      for (const kind of ['retention_upload','retention_output']) await h.database.execute(`UPDATE media_cleanup_operations SET kind='${kind}',status='prepared',action=NULL WHERE id='unresolved'`)
      await h.database.execute("UPDATE media_cleanup_operations SET status='completed' WHERE id='unresolved'")
      await h.database.execute("INSERT INTO media_cleanup_targets(operation_id,kind,target_id,user_id,refund_required,notify_owner) VALUES ('op','upload','generation','owner',1,1)")
      await h.database.execute("UPDATE media_gc_state SET cursor='opaque-cursor',revision=3 WHERE prefix='uploads/'")
      expect(await h.database.first("SELECT cursor,revision FROM media_gc_state WHERE prefix='uploads/'")).toEqual({ cursor: 'opaque-cursor',revision: 3 })
    } finally { await h.close() }
  })
})
it('SQLite真实旧schema升级保留业务全行；重复SQL拒绝且不重置计划/游标',async () => {
  const sqlite = new DatabaseSync(':memory:')
  try {
    migrate(sqlite,1,27); sqlite.exec(seed)
    const db = createD1Database(d1Shim(sqlite) as unknown as D1Database), before = await businessRows(db)
    const sql = await readFile(migration,'utf8'); sqlite.exec(sql)
    expect(await businessRows(db)).toEqual(before)
    await createPlan(db,'0028')
    await db.execute("UPDATE media_cleanup_operations SET status='prepared',prepared_at='prepared' WHERE id='op'")
    await db.execute("UPDATE media_gc_state SET cursor='live-cursor',revision=4 WHERE prefix='uploads/'")
    const live = await cleanupRows(db)
    expect(() => sqlite.exec(sql)).toThrow(/already exists/i)
    expect(await cleanupRows(db)).toEqual(live)
  } finally { sqlite.close() }
})
it('PG真实旧schema runner升级及重跑保留业务全行和live计划/游标',async () => {
  const h = await createPostgresHarness(), root = '.tmp/static-frontend-vps-api/S36.1.4.7.2.2.1'
  await mkdir(root,{ recursive: true })
  const directory = await mkdtemp(join(root,'old-migrations-')), client = await h.pool.connect()
  try {
    for (const file of (await readdir('migrations/postgres')).filter(file => /^\d{4}_.*\.sql$/.test(file) && Number(file.slice(0,4)) <= 11)) await copyFile(join('migrations/postgres',file),join(directory,file))
    await migratePostgres(client,directory); await client.query(seed)
    const db = createPostgresDatabase(client), before = await businessRows(db)
    await copyFile(join('migrations/postgres',pgMigration),join(directory,pgMigration))
    expect(await migratePostgres(client,directory)).toEqual([pgMigration])
    expect(await businessRows(db)).toEqual(before)
    await createPlan(db,'0028')
    await db.execute("UPDATE media_cleanup_operations SET status='prepared',prepared_at='prepared' WHERE id='op'")
    await db.execute("UPDATE media_gc_state SET cursor='live-cursor',revision=4 WHERE prefix='outputs/'")
    const live = await cleanupRows(db)
    expect(await migratePostgres(client,directory)).toEqual([])
    expect(await cleanupRows(db)).toEqual(live)
  } finally {
    client.release()
    try { await h.close() } finally { await rm(directory,{ recursive: true,force: true }) }
  }
})
