import { expect, test, vi } from 'vitest'
import { migratePostgres } from '../../scripts/migrate-postgres.ts'
import { createPostgresDatabase } from '../../src/server/platform/database/postgres'
import { withPostgresTransaction } from '../../src/server/platform/database/postgres-transactions'
import { isCheckViolation, isLedgerIdempotencyConflict } from '../../src/server/platform/database/errors'
import { createPostgresHarness } from './postgres-harness'

/** 独立 schema 验证实际协议，单连接池使泄漏直接表现为后续查询超时。 */
async function withDatabase(run: (pool: import('pg').Pool) => Promise<void>) {
  const harness = await createPostgresHarness()
  harness.pool.options.max = 1
  try {
    const client = await harness.pool.connect()
    try { await migratePostgres(client) } finally { client.release() }
    await run(harness.pool)
    await harness.pool.query('SELECT 1')
    expect(harness.pool.idleCount).toBe(1)
  } finally { await harness.close() }
}

const insert = 'INSERT INTO users(id,email,created_at) VALUES ($1,$2,$3)'
const now = '2026-10-27T00:00:00.000Z'

test('绑定读取、修改行数和缺失单行保留 PG 方言与值', async () => {
  await withDatabase(async (pool) => {
    const db = createPostgresDatabase(pool)
    const attack = "x'); DROP TABLE users; --"
    expect(await db.execute(insert, [attack, 'a@example.com', now])).toEqual({ changes: 1 })
    expect(await db.first('SELECT id FROM users WHERE id=$1', [attack])).toEqual({ id: attack })
    expect(await db.first('SELECT id FROM users WHERE id=$1', ['missing'])).toBeNull()
    expect(await db.query('SELECT $1::integer AS flag, $2::bytea AS bytes, $3::text AS empty', [true, new Uint8Array([0, 255]), null]))
      .toEqual([{ flag: 1, bytes: Buffer.from([0, 255]), empty: null }])
    expect(await db.execute('UPDATE users SET credits=2 WHERE id=$1', ['missing'])).toEqual({ changes: 0 })
  })
})

test('多步 SQL 失败整体回滚，保留具体 PG 错误并归还连接', async () => {
  await withDatabase(async (pool) => {
    let original: unknown
    const rejected = await withPostgresTransaction(pool, async (db) => {
      await db.execute(insert, ['u', 'a@example.com', now])
      try { await db.execute("UPDATE users SET credits=-1 WHERE id='u'") } catch (error) {
        original = error
        throw error
      }
    }).catch((error: unknown) => error)
    expect(rejected).toBe(original)
    expect(original).toMatchObject({ code: '23514', table: 'users', constraint: 'users_credits_check', stack: expect.any(String) })
    expect(isCheckViolation(original, 'referral_claim_guard')).toBe(false)
    expect(await createPostgresDatabase(pool).query('SELECT id FROM users')).toEqual([])
  })
})

test('提交成功可再使用连接，程序错误保持身份、cause 和堆栈并回滚', async () => {
  await withDatabase(async (pool) => {
    expect(await withPostgresTransaction(pool, async (db) => {
      await db.execute(insert, ['u', 'a@example.com', now])
      return 'committed'
    })).toBe('committed')
    const cause = new Error('root')
    const failure = new Error('business bug', { cause })
    const stack = failure.stack
    await expect(withPostgresTransaction(pool, async (db) => {
      await db.execute('UPDATE users SET credits=7')
      throw failure
    })).rejects.toBe(failure)
    expect(failure.cause).toBe(cause)
    expect(failure.stack).toBe(stack)
    expect(await createPostgresDatabase(pool).first('SELECT credits FROM users')).toEqual({ credits: 0 })
  })
})

test('唯一冲突按真实约束分类，未知约束不伪装幂等', async () => {
  await withDatabase(async (pool) => {
    const db = createPostgresDatabase(pool)
    await db.execute(insert, ['u', 'a@example.com', now])
    const userConflict = await db.execute(insert, ['v', 'a@example.com', now]).catch((error: unknown) => error)
    expect(userConflict).toMatchObject({ code: '23505', table: 'users', constraint: 'users_email_key' })
    expect(isLedgerIdempotencyConflict(userConflict)).toBe(false)
    await db.execute("INSERT INTO credit_ledger(id,user_id,delta,reason,idempotency_key,created_at) VALUES ('l','u',1,'purchase','order:o',$1)", [now])
    const conflict = await db.execute("INSERT INTO credit_ledger(id,user_id,delta,reason,idempotency_key,created_at) VALUES ('m','u',1,'purchase','order:o',$1)", [now]).catch((error: unknown) => error)
    expect(isLedgerIdempotencyConflict(conflict)).toBe(true)
  })
})

test('回滚失败丢弃连接且不覆盖主异常，后续连接仍可使用', async () => {
  await withDatabase(async (pool) => {
    const client = await pool.connect()
    const connection = { connect: async () => client }
    const failure = new Error('original')
    await expect(withPostgresTransaction(connection, async () => {
      vi.spyOn(client, 'query').mockRejectedValueOnce(new Error('rollback unavailable'))
      throw failure
    })).rejects.toBe(failure)
    expect(pool.totalCount).toBe(0)
    expect((await pool.query('SELECT 1 AS value')).rows).toEqual([{ value: 1 }])
  })
})

test.each([false, true])('释放失败保持主异常优先，成功时明确报告清理失败：%s', async (failWork) => {
  await withDatabase(async (pool) => {
    const client = await pool.connect()
    const release = client.release.bind(client)
    const cleanup = new Error('release failure')
    vi.spyOn(client, 'release').mockImplementation(() => { release(); throw cleanup })
    const connection = { connect: async () => client }
    const failure = new Error('original', { cause: new Error('root') })
    try {
      await expect(withPostgresTransaction(connection, async () => {
        if (failWork) throw failure
        return 'ok'
      })).rejects.toBe(failWork ? failure : cleanup)
    } finally {
      vi.mocked(client.release).mockRestore()
    }
    expect((await pool.query('SELECT 1 AS value')).rows).toEqual([{ value: 1 }])
  })
})
