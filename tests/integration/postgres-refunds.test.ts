import { expect, test } from 'vitest'
import type { Pool } from 'pg'
import { migratePostgres } from '../../scripts/migrate-postgres.ts'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { withPostgresAccountTransaction } from '../../src/server/platform/database/postgres-transactions'
import { applyPostgresGenerationRefund, refundPostgresGeneration } from '../../src/server/platform/database/postgres-refunds'
import { createPostgresHarness } from './postgres-harness'

const now = '2026-10-27T00:00:00.000Z'
const refund = { userId: 'u', generationId: 'g', note: 'provider failure', now }

/** 场景独占 schema，退款竞争使用真实连接和账户锁。 */
async function scenario(run: (pool: Pool) => Promise<void>) {
  const harness = await createPostgresHarness()
  try {
    const client = await harness.pool.connect()
    try { await migratePostgres(client) } finally { client.release() }
    await harness.pool.query("INSERT INTO users(id,email,created_at) VALUES ('u','u@example.com',$1),('other','other@example.com',$1)", [now])
    await harness.pool.query(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,status,provider,created_at,updated_at)
      VALUES ('g','u','t','d',5,7,'upload','processing','mock',$1,$1)`, [now])
    await run(harness.pool)
  } finally { await harness.close() }
}

/** 核对余额缓存、批次和流水，防止只改其中一项。 */
async function balance(pool: Pool, expected: number) {
  expect((await pool.query(`SELECT credits,
    (SELECT COALESCE(SUM(delta),0)::integer FROM credit_ledger WHERE user_id='u') AS ledger,
    (SELECT COALESCE(SUM(remaining),0)::integer FROM credit_grants WHERE user_id='u') AS grants FROM users WHERE id='u'`)).rows)
    .toEqual([{ credits: expected, ledger: expected, grants: expected }])
}

/** 构造两批真实扣费明细，之后第一批到期。 */
async function spent(pool: Pool) {
  await postPostgresLedger(pool, { userId: 'u', delta: 4, reason: 'purchase', idempotencyKey: 'order:a', refId: 'a', expiresAt: '2090-01-01' })
  await postPostgresLedger(pool, { userId: 'u', delta: 6, reason: 'purchase', idempotencyKey: 'order:b', refId: 'b' })
  await postPostgresLedger(pool, { userId: 'u', delta: -7, reason: 'generation', idempotencyKey: 'generation:g', refId: 'g' })
  await pool.query("UPDATE credit_grants SET expires_at='2020-01-01' WHERE ref_id='a'")
}

test('并发失败退款只一次，按原分摊退回已到期和永久批次', async () => {
  await scenario(async (pool) => {
    await spent(pool)
    const results = await Promise.all(Array.from({ length: 6 }, () => refundPostgresGeneration(pool, refund)))
    expect(results.filter(Boolean)).toHaveLength(1)
    await balance(pool, 10)
    expect((await pool.query('SELECT ref_id,remaining FROM credit_grants ORDER BY ref_id')).rows).toEqual([{ ref_id: 'a', remaining: 4 }, { ref_id: 'b', remaining: 6 }])
    expect((await pool.query('SELECT status,refunded,completed_at FROM generations')).rows).toEqual([{ status: 'failed', refunded: 1, completed_at: now }])
    expect((await pool.query("SELECT delta,idempotency_key FROM credit_ledger WHERE reason='generation_refund'")).rows).toEqual([{ delta: 7, idempotency_key: 'generation_refund:g' }])
    // 到期批次退回后由正常扣费入口作废，不能借退款延长有效期。
    await postPostgresLedger(pool, { userId: 'u', delta: -1, reason: 'generation', idempotencyKey: 'generation:next' })
    await balance(pool, 5)
  })
})

test('无分摊的旧任务补一个永久批次', async () => {
  await scenario(async (pool) => {
    // 模拟旧版本已有扣费流水，但尚未启用分摊批次。
    await pool.query("INSERT INTO credit_ledger(id,user_id,delta,reason,idempotency_key,created_at) VALUES ('old','u',-7,'generation','generation:g',$1)", [now])
    expect(await refundPostgresGeneration(pool, refund)).toBe(true)
    expect(await refundPostgresGeneration(pool, refund)).toBe(false)
    expect((await pool.query('SELECT source,amount,remaining,expires_at FROM credit_grants')).rows).toEqual([{ source: 'generation_refund', amount: 7, remaining: 7, expires_at: null }])
    expect((await pool.query("SELECT credits FROM users WHERE id='u'")).rows).toEqual([{ credits: 7 }])
    expect((await pool.query('SELECT SUM(delta)::integer AS delta FROM credit_ledger')).rows).toEqual([{ delta: 0 }])
  })
})

test('跨账户、缺失和成功任务拒绝退款，未知唯一约束原样回滚', async () => {
  await scenario(async (pool) => {
    await spent(pool)
    await expect(refundPostgresGeneration(pool, { ...refund, userId: 'other' })).rejects.toThrow('Generation ownership mismatch')
    await expect(refundPostgresGeneration(pool, { ...refund, generationId: 'missing' })).rejects.toThrow('Generation not found')
    await pool.query("UPDATE generations SET status='succeeded'")
    await expect(refundPostgresGeneration(pool, refund)).rejects.toThrow('Succeeded generation cannot be refunded')
    await pool.query("UPDATE generations SET status='processing'")
    await pool.query('ALTER TABLE credit_ledger ADD CONSTRAINT unknown_note UNIQUE (note)')
    await pool.query("UPDATE credit_ledger SET note=$1 WHERE idempotency_key='order:a'", [refund.note])
    const error = await refundPostgresGeneration(pool, refund).catch((failure: unknown) => failure)
    expect(error).toMatchObject({ code: '23505', constraint: 'unknown_note', stack: expect.any(String) })
    await balance(pool, 3)
    expect((await pool.query('SELECT status,refunded,completed_at FROM generations')).rows).toEqual([{ status: 'processing', refunded: 0, completed_at: null }])
    expect((await pool.query("SELECT * FROM credit_ledger WHERE reason='generation_refund'")).rows).toEqual([])
  })
})

test('余额重算故障回滚已写退款流水、批次及失败标记', async () => {
  await scenario(async (pool) => {
    await spent(pool)
    await pool.query('ALTER TABLE users ADD CONSTRAINT reject_refund_balance CHECK (credits<=3)')
    const error = await refundPostgresGeneration(pool, refund).catch((failure: unknown) => failure)
    expect(error).toMatchObject({ code: '23514', constraint: 'reject_refund_balance', stack: expect.any(String) })
    await balance(pool, 3)
    expect((await pool.query('SELECT ref_id,remaining FROM credit_grants ORDER BY ref_id')).rows).toEqual([{ ref_id: 'a', remaining: 0 }, { ref_id: 'b', remaining: 3 }])
    expect((await pool.query('SELECT status,refunded FROM generations')).rows).toEqual([{ status: 'processing', refunded: 0 }])
    expect((await pool.query("SELECT * FROM credit_ledger WHERE reason='generation_refund'")).rows).toEqual([])
  })
})


test('已锁组合入口要求同事务预先设置失败和退款标记', async () => {
  await scenario(async (pool) => {
    await spent(pool)
    await expect(withPostgresAccountTransaction(pool, ['u'], (database) => applyPostgresGenerationRefund(database, refund)))
      .rejects.toThrow('Generation must be failed and marked refunded')
    await balance(pool, 3)
    const result = await withPostgresAccountTransaction(pool, ['u'], async (database) => {
      await database.execute("UPDATE generations SET status='failed',refunded=1 WHERE id=$1", ['g'])
      return applyPostgresGenerationRefund(database, refund)
    })
    expect(result).toBe(true)
    await balance(pool, 10)
  })
})

test('相同业务键被其他流水类型占用不能当作已退款', async () => {
  await scenario(async (pool) => {
    await spent(pool)
    await pool.query(`INSERT INTO credit_ledger(id,user_id,delta,reason,ref_id,idempotency_key,created_at)
      VALUES ('wrong','u',7,'purchase','g','generation_refund:g',$1)`, [now])
    await expect(refundPostgresGeneration(pool, refund)).rejects.toThrow('Generation refund ledger mismatch')
    expect((await pool.query('SELECT status,refunded FROM generations')).rows).toEqual([{ status: 'processing', refunded: 0 }])
    expect((await pool.query("SELECT credits FROM users WHERE id='u'")).rows).toEqual([{ credits: 3 }])
  })
})
