import { expect, test } from 'vitest'
import type { Pool } from 'pg'
import { migratePostgres } from '../../scripts/migrate-postgres.ts'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { isLedgerIdempotencyConflict } from '../../src/server/platform/database/errors'
import { createPostgresHarness } from './postgres-harness'

/** 每个场景独占真实 schema，账户锁仍由真实多连接竞争验证。 */
async function withAccount(run: (pool: Pool) => Promise<void>) {
  const harness = await createPostgresHarness()
  try {
    const client = await harness.pool.connect()
    try { await migratePostgres(client) } finally { client.release() }
    await harness.pool.query("INSERT INTO users(id,email,created_at) VALUES ('u','u@example.com',$1)", [new Date().toISOString()])
    await run(harness.pool)
  } finally { await harness.close() }
}

/** 流水、批次和余额缓存必须同时等于预期值。 */
async function consistent(pool: Pool, expected: number) {
  const result = await pool.query(`SELECT credits,
    (SELECT COALESCE(SUM(delta),0)::integer FROM credit_ledger WHERE user_id='u') AS ledger,
    (SELECT COALESCE(SUM(remaining),0)::integer FROM credit_grants WHERE user_id='u') AS grants FROM users WHERE id='u'`)
  expect(result.rows).toEqual([{ credits: expected, ledger: expected, grants: expected }])
}

const entry = (delta: number, idempotencyKey: string, extra = {}) => ({ userId: 'u', delta, reason: 'purchase' as const, idempotencyKey, ...extra })

test('入账建批次，余额恰够扣清；零金额仅记流水', async () => {
  await withAccount(async (pool) => {
    await postPostgresLedger(pool, entry(10, 'order:o'))
    await consistent(pool, 10)
    await postPostgresLedger(pool, entry(-10, 'generation:g'))
    await postPostgresLedger(pool, entry(0, 'zero:z'))
    await consistent(pool, 0)
    expect((await pool.query('SELECT amount FROM credit_allocations')).rows).toEqual([{ amount: 10 }])
    expect((await pool.query('SELECT count(*)::integer AS n FROM credit_grants')).rows).toEqual([{ n: 1 }])
  })
})

test('差一分余额不足，失败无流水或分摊残余', async () => {
  await withAccount(async (pool) => {
    await postPostgresLedger(pool, entry(9, 'order:o'))
    await expect(postPostgresLedger(pool, entry(-10, 'generation:g'))).rejects.toThrow('Insufficient credits')
    await consistent(pool, 9)
    expect((await pool.query('SELECT * FROM credit_allocations')).rows).toEqual([])
    expect((await pool.query('SELECT count(*)::integer AS n FROM credit_ledger')).rows).toEqual([{ n: 1 }])
  })
})

test('同账户真实并发不超扣；重复入账由精确约束整体回滚', async () => {
  await withAccount(async (pool) => {
    await postPostgresLedger(pool, entry(10, 'order:o'))
    const spends = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => postPostgresLedger(pool, entry(-3, `generation:${i}`))))
    expect(spends.filter((r) => r.status === 'fulfilled')).toHaveLength(3)
    for (const result of spends) if (result.status === 'rejected') expect(result.reason.message).toBe('Insufficient credits')
    await consistent(pool, 1)
    const duplicates = await Promise.allSettled(Array.from({ length: 5 }, () => postPostgresLedger(pool, entry(7, 'order:same'))))
    expect(duplicates.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    for (const result of duplicates) if (result.status === 'rejected') expect(isLedgerIdempotencyConflict(result.reason)).toBe(true)
    await consistent(pool, 8)
    expect((await pool.query('SELECT count(*)::integer AS n FROM credit_grants')).rows).toEqual([{ n: 2 }])
  })
})

test('先到期再扣，分摊同日期依创建时间及 id 稳定排序', async () => {
  await withAccount(async (pool) => {
    const now = Date.now()
    await postPostgresLedger(pool, entry(4, 'expired', { expiresAt: new Date(now - 1000).toISOString() }))
    await postPostgresLedger(pool, entry(6, 'late', { expiresAt: new Date(now + 86400000).toISOString() }))
    await postPostgresLedger(pool, entry(8, 'forever'))
    await postPostgresLedger(pool, entry(-7, 'generation:g'))
    await consistent(pool, 7)
    expect((await pool.query(`SELECT g.expires_at IS NULL AS forever,a.amount FROM credit_allocations a JOIN credit_grants g ON g.id=a.grant_id ORDER BY forever`)).rows)
      .toEqual([{ forever: false, amount: 6 }, { forever: true, amount: 1 }])
    expect((await pool.query("SELECT delta FROM credit_ledger WHERE reason='expire'")).rows).toEqual([{ delta: -4 }])
  })
})

test('未知约束保留 PG 身份与堆栈，事务不留下新增批次', async () => {
  await withAccount(async (pool) => {
    await pool.query("ALTER TABLE credit_ledger ADD CONSTRAINT reject_note CHECK (note IS DISTINCT FROM 'reject')")
    const error = await postPostgresLedger(pool, entry(5, 'order:o', { note: 'reject' })).catch((failure: unknown) => failure)
    expect(error).toMatchObject({ code: '23514', constraint: 'reject_note', stack: expect.any(String) })
    expect(isLedgerIdempotencyConflict(error)).toBe(false)
    await consistent(pool, 0)
    expect((await pool.query('SELECT * FROM credit_grants')).rows).toEqual([])
  })
})

test('相同到期日按创建时间及 id 分配，重复扣费只报告流水幂等冲突', async () => {
  await withAccount(async (pool) => {
    const expiresAt = new Date(Date.now() + 86400000).toISOString()
    for (const key of ['c', 'b', 'a']) await postPostgresLedger(pool, entry(3, key, { expiresAt, refId: key }))
    // 明确给定业务排序数据，不依赖随机 ID 或执行时钟的巧合。
    await pool.query("UPDATE credit_grants SET id=ref_id, created_at=CASE WHEN ref_id='c' THEN '2026-01-01' ELSE '2026-01-02' END")
    await postPostgresLedger(pool, entry(-7, 'generation:stable'))
    expect((await pool.query('SELECT grant_id,amount FROM credit_allocations ORDER BY grant_id')).rows)
      .toEqual([{ grant_id: 'a', amount: 3 }, { grant_id: 'b', amount: 1 }, { grant_id: 'c', amount: 3 }])
    const duplicate = await postPostgresLedger(pool, entry(-7, 'generation:stable')).catch((error: unknown) => error)
    expect(isLedgerIdempotencyConflict(duplicate)).toBe(true)
    await consistent(pool, 2)
  })
})
