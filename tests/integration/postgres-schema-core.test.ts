import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test } from 'vitest'
import { migratePostgres } from '../../scripts/migrate-postgres.ts'
import { createPostgresHarness } from './postgres-harness'

/** 每个用例只迁移自己新建的 schema，连接始终归还后再清理。 */
async function withDatabase(run: (client: import('pg').PoolClient) => Promise<void>) {
  const db = await createPostgresHarness()
  const client = await db.pool.connect()
  try { await run(client) } finally { client.release(); await db.close() }
}

test('核心迁移支持实际业务读写、约束、索引和重复执行', async () => {
  await withDatabase(async (client) => {
    expect(await migratePostgres(client)).toContain('0001_core.sql')
    const registered = (await client.query('SELECT name,checksum FROM schema_migrations ORDER BY name')).rows
    const now = '2026-10-27T00:00:00.000Z'
    await client.query('INSERT INTO users(id,email,created_at) VALUES ($1,$2,$3)', ['u', 'a@example.com', now])
    await client.query('INSERT INTO sessions(id,user_id,expires_at,created_at) VALUES ($1,$2,$3,$3)', ['s', 'u', now])
    await client.query(`INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,created_at,updated_at)
      VALUES ('o','u','mock','starter',10,100,'USD',$1,$1)`, [now])
    await client.query(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,provider,created_at,updated_at)
      VALUES ('g','u','t','short',5,10,'upload','mock',$1,$1)`, [now])
    expect((await client.query('SELECT credits,created_at FROM users')).rows).toEqual([{ credits: 0, created_at: now }])
    expect((await client.query('SELECT status,refunded,share_id FROM generations')).rows).toEqual([{ status: 'queued', refunded: 0, share_id: null }])
    await expect(client.query("UPDATE users SET credits=-1 WHERE id='u'")).rejects.toMatchObject({ code: '23514' })
    await expect(client.query("UPDATE generations SET status='unknown'")).rejects.toMatchObject({ code: '23514' })
    await expect(client.query("DELETE FROM users WHERE id='u'")).rejects.toMatchObject({ code: '23503' })
    await expect(client.query('INSERT INTO users(id,email,created_at) VALUES ($1,$2,$3)', ['v', 'a@example.com', now])).rejects.toMatchObject({ code: '23505' })
    expect((await client.query("SELECT indexname FROM pg_indexes WHERE schemaname=current_schema() AND indexname='idx_generations_share'")).rowCount).toBe(1)
    expect(await migratePostgres(client)).toEqual([])
    expect((await client.query('SELECT name,checksum FROM schema_migrations ORDER BY name')).rows).toEqual(registered)
    await client.query('DELETE FROM orders'); await client.query('DELETE FROM users')
    expect((await client.query('SELECT * FROM sessions')).rowCount).toBe(0)
    expect((await client.query('SELECT * FROM generations')).rowCount).toBe(0)
  })
})

test('失败迁移保留原始 PG 错误并原子回滚，已登记内容不可变更', async () => {
  const directory = await mkdtemp(resolve('.tmp/static-frontend-vps-api/S19.3/migrations-'))
  try {
    const core = await readFile('migrations/postgres/0001_core.sql', 'utf8')
    await writeFile(resolve(directory, '0001_core.sql'), core)
    await withDatabase(async (client) => {
      await migratePostgres(client, directory)
      await writeFile(resolve(directory, '0002_failure.sql'), 'CREATE TABLE partial_write(id integer); INSERT INTO missing_table VALUES (1);')
      await expect(migratePostgres(client, directory)).rejects.toMatchObject({ code: '42P01' })
      expect((await client.query("SELECT to_regclass('partial_write') AS name")).rows).toEqual([{ name: null }])
      expect((await client.query('SELECT count(*)::integer AS count FROM schema_migrations')).rows).toEqual([{ count: 1 }])
      await rm(resolve(directory, '0002_failure.sql'))
      await writeFile(resolve(directory, '0001_core.sql'), `${core}\n-- changed`)
      await expect(migratePostgres(client, directory)).rejects.toThrow(/校验和/)
      await rm(resolve(directory, '0001_core.sql'))
      await expect(migratePostgres(client, directory)).rejects.toThrow(/缺少已应用/)
    })
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('释放锁失败不覆盖迁移错误；成功迁移后的释放失败仍然可见', async () => {
  await withDatabase(async (client) => {
    await migratePostgres(client)
    const migrationError = new Error('原始登记读取错误')
    const unlockError = new Error('连接释放错误')
    // 只注入无法稳定制造的连接断裂边界，其余查询继续使用真实专用连接。
    const query = client.query.bind(client)
    let failMigration = true
    client.query = ((sql: string, values?: unknown[]) => {
      if (sql.startsWith('SELECT name,checksum') && failMigration) return Promise.reject(migrationError)
      if (sql.startsWith('SELECT pg_advisory_unlock')) return Promise.reject(unlockError)
      return query(sql, values)
    }) as typeof client.query
    try {
      await expect(migratePostgres(client)).rejects.toBe(migrationError)
      failMigration = false
      await expect(migratePostgres(client)).rejects.toBe(unlockError)
    } finally {
      client.query = query
      await query('SELECT pg_advisory_unlock_all()')
    }
  })
})
