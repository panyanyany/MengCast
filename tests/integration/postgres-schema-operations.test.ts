import { DatabaseSync } from 'node:sqlite'
import { expect, test } from 'vitest'
import { migratePostgres } from '../../scripts/migrate-postgres.ts'
import { migrate } from '../unit/d1-sqlite'
import { createPostgresHarness } from './postgres-harness'

/** 使用真实 PG 持久化运营数据，独立 SQLite 仅提供现有 schema 的完整性参照。 */
async function withOperations(run: (client: import('pg').PoolClient) => Promise<void>) {
  const db = await createPostgresHarness()
  const client = await db.pool.connect()
  try { await migratePostgres(client); await run(client) }
  finally { client.release(); await db.close() }
}

test('全部原有业务表、列、查询索引及外键删除行为均有 PostgreSQL 对应', async () => {
  await withOperations(async (client) => {
    const sqlite = new DatabaseSync(':memory:')
    try {
      migrate(sqlite)
      const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()
      // 这六张表用于D1批内准入、失败退款和提交启动断言；PG使用原生事务，不建对应空表。
      const d1AdmissionGuards = ['generation_daily_guard', 'generation_active_guard', 'generation_account_guard', 'generation_upload_guard', 'generation_failure_guard', 'generation_start_guard']
      expect(tables.map((row) => row.name)).toEqual(expect.arrayContaining(d1AdmissionGuards))
      expect((await client.query("SELECT to_regclass('generation_failure_guard') AS name")).rows).toEqual([{ name: null }])
      expect((await client.query("SELECT to_regclass('generation_start_guard') AS name")).rows).toEqual([{ name: null }])
      for (const { name } of tables) {
        if (d1AdmissionGuards.includes(String(name))) continue
        const columns = sqlite.prepare(`PRAGMA table_info("${name}")`).all().map((row) => row.name).sort()
        const actual = await client.query('SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1', [name])
        expect(actual.rows.map((row) => row.column_name).sort(), String(name)).toEqual(columns)
        const foreignKeys = sqlite.prepare(`PRAGMA foreign_key_list("${name}")`).all()
          .map((row) => `${row.from}:${row.table}:${row.to}:${row.on_delete}`).sort()
        const pgKeys = await client.query(`SELECT a.attname AS column_name, f.relname AS target, b.attname AS target_column,
          CASE c.confdeltype WHEN 'c' THEN 'CASCADE' WHEN 'a' THEN 'NO ACTION' ELSE c.confdeltype::text END AS deletion
          FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_class f ON f.oid=c.confrelid
          JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=c.conkey[1]
          JOIN pg_attribute b ON b.attrelid=f.oid AND b.attnum=c.confkey[1]
          WHERE c.contype='f' AND t.relnamespace=current_schema()::regnamespace AND t.relname=$1`, [name])
        expect(pgKeys.rows.map((row) => `${row.column_name}:${row.target}:${row.target_column}:${row.deletion}`).sort()).toEqual(foreignKeys)
      }
      const expectedIndexes = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL").all().map((row) => row.name).sort()
      // 新submission显式部分唯一索引没有idx_前缀，同样必须完整比较而不能过滤遗漏。
      expect(expectedIndexes).toContain('generation_submission_initial_unique')
      const indexes = await client.query(`SELECT indexname FROM pg_indexes WHERE schemaname=current_schema()
        AND (indexname LIKE 'idx_%' OR indexname='generation_submission_initial_unique')`)
      expect(indexes.rows.map((row) => row.indexname).sort()).toEqual(expectedIndexes)
      for (const name of expectedIndexes) {
        const expected = sqlite.prepare(`PRAGMA index_info("${name}")`).all().map((row) => row.name)
        const actual = await client.query(`SELECT a.attname FROM pg_index i
          JOIN pg_class idx ON idx.oid=i.indexrelid
          CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum,position)
          JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.attnum
          WHERE idx.relnamespace=current_schema()::regnamespace AND idx.relname=$1 ORDER BY k.position`, [name])
        expect(actual.rows.map((row) => row.attname), String(name)).toEqual(expected)
      }
    } finally { sqlite.close() }
  })
})

test('订阅、回调、邮件及运营记录持久化并保留唯一约束、原始错误和删除语义', async () => {
  await withOperations(async (client) => {
    await client.query("INSERT INTO users(id,email,created_at) VALUES ('u','u@example.com','2026-01-01'),('v','v@example.com','2026-01-01')")
    const subscription = `INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,credits_per_month,amount_cents,currency,status,created_at,updated_at)
      VALUES ($1,'u','mock','provider-sub','pro','year',10,1200,'USD','active','2026-01-01','2026-01-01')`
    await client.query(subscription, ['sub'])
    await expect(client.query(subscription, ['repeat'])).rejects.toMatchObject({ code: '23505', constraint: 'subscriptions_provider_provider_subscription_id_key' })
    await expect(client.query("DELETE FROM users WHERE id='u'")).rejects.toMatchObject({ code: '23503', table: 'subscriptions' })
    await client.query(`INSERT INTO email_outbox(id,dedupe_key,template,to_email,user_id,next_attempt_at,created_at)
      VALUES ('mail','generation:g','generation_succeeded','u@example.com','u','2026-01-01','2026-01-01')`)
    await expect(client.query(`INSERT INTO email_outbox(id,dedupe_key,template,to_email,next_attempt_at,created_at)
      VALUES ('repeat','generation:g','generation_succeeded','u@example.com','now','now')`)).rejects.toMatchObject({ code: '23505', constraint: 'email_outbox_dedupe_key_key' })
    await client.query(`INSERT INTO payment_events VALUES ('event','mock','paid:1','paid','o','failed','retry','{}','2026-01-01')`)
    await expect(client.query(`INSERT INTO payment_events VALUES ('repeat','mock','paid:1','paid','o','processed',NULL,'{}','now')`))
      .rejects.toMatchObject({ code: '23505', constraint: 'payment_events_provider_event_id_key' })
    await client.query("INSERT INTO settings VALUES ('limits','{\"daily\":10}','admin','2026-01-01')")
    await client.query("INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at,sha256) VALUES ('upload','v','input','image/png',10,'2026-01-01','hash')")
    await client.query(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,provider,created_at,updated_at,share_id)
      VALUES ('g','v','t','d',5,1,'upload','mock','now','now','share')`)
    await client.query(`INSERT INTO takedown_requests(id,reporter_name,reporter_email,content_ref,generation_id,reason,due_at,created_at)
      VALUES ('report','Reporter','r@example.com','/v/share','g','copyright','2026-01-03','2026-01-01')`)
    await client.query("INSERT INTO blocked_media VALUES ('hash','report','2026-01-01')")
    await client.query("INSERT INTO contact_messages(id,email,topic,message,created_at) VALUES ('contact','r@example.com','help','details','2026-01-01')")
    await client.query("INSERT INTO admin_audit VALUES ('audit','admin','remove','generation','g','{}','2026-01-01')")
    await client.query("INSERT INTO visit_stats VALUES ('2026-01-01','direct','','','desktop',1)")
    await client.query("INSERT INTO deleted_accounts VALUES ('email-hash','2026-01-01')")
    expect((await client.query("SELECT interval,cancel_at_period_end FROM subscriptions")).rows).toEqual([{ interval: 'year', cancel_at_period_end: 0 }])
    expect((await client.query("SELECT params,status,attempts FROM email_outbox")).rows).toEqual([{ params: '{}', status: 'pending', attempts: 0 }])
    await client.query('BEGIN')
    await client.query("UPDATE settings SET value='{}'")
    await expect(client.query("UPDATE takedown_requests SET reason='invalid'"))
      .rejects.toMatchObject({ code: '23514', constraint: 'takedown_requests_reason_check' })
    await client.query('ROLLBACK')
    expect((await client.query('SELECT value FROM settings')).rows).toEqual([{ value: '{"daily":10}' }])
    await client.query("DELETE FROM users WHERE id='v'")
    expect((await client.query('SELECT * FROM uploads')).rowCount).toBe(0)
    expect((await client.query('SELECT * FROM generations')).rowCount).toBe(0)
    // 举报与审计不级联删除，保留合规记录；邮件账户引用同样沿用显式清理策略。
    expect((await client.query('SELECT generation_id FROM takedown_requests')).rows).toEqual([{ generation_id: 'g' }])
    await client.query("DELETE FROM subscriptions; DELETE FROM users WHERE id='u'")
    expect((await client.query('SELECT user_id FROM email_outbox')).rows).toEqual([{ user_id: 'u' }])
  })
})
