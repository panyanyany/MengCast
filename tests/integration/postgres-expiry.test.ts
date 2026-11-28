import { expect, test } from 'vitest'
import type { Pool } from 'pg'
import { migratePostgres } from '../../scripts/migrate-postgres.ts'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { alignPostgresSubscriptionGrant, applyPostgresClawback, clawbackPostgresCredits, expirePostgresAccount } from '../../src/server/platform/database/postgres-expiry'
import { withPostgresAccountTransaction } from '../../src/server/platform/database/postgres-transactions'
import { refundPostgresGeneration } from '../../src/server/platform/database/postgres-refunds'
import { createPostgresHarness } from './postgres-harness'

const now = '2100-01-01T00:00:00.000Z'
const reclaim = { userId: 'u', maxAmount: 6, reason: 'order_refund' as const, idempotencyKey: 'refund:o', preferRefId: 'o' }

/** 场景独占真实 schema，所有账户操作走实际事务。 */
async function scenario(run: (pool: Pool) => Promise<void>) {
  const harness = await createPostgresHarness()
  try {
    const client = await harness.pool.connect()
    try { await migratePostgres(client) } finally { client.release() }
    await harness.pool.query("INSERT INTO users(id,email,created_at) VALUES ('u','u@example.com',$1),('other','other@example.com',$1)", [now])
    await run(harness.pool)
  } finally { await harness.close() }
}

/** 三方账务一致，而非只检查返回值。 */
async function balance(pool: Pool, expected: number) {
  expect((await pool.query(`SELECT credits,
    (SELECT COALESCE(SUM(delta),0)::integer FROM credit_ledger WHERE user_id='u') AS ledger,
    (SELECT COALESCE(SUM(remaining),0)::integer FROM credit_grants WHERE user_id='u') AS grants FROM users WHERE id='u'`)).rows)
    .toEqual([{ credits: expected, ledger: expected, grants: expected }])
}

/** 入账使用正式入口，设置不同来源与有效期。 */
async function grant(pool: Pool, refId: string, delta: number, expiresAt?: string) {
  await postPostgresLedger(pool, { userId: 'u', delta, refId, reason: 'subscription', idempotencyKey: `order:${refId}`, expiresAt })
}

test('到期重复和并发扣费回收不会重复作废或超扣', async () => {
  await scenario(async pool => {
    await grant(pool, 'expired', 4, '2090-01-01')
    await grant(pool, 'o', 10)
    await Promise.all([
      expirePostgresAccount(pool, 'u', now), expirePostgresAccount(pool, 'u', now),
      postPostgresLedger(pool, { userId: 'u', delta: -3, reason: 'generation', idempotencyKey: 'generation:g' }),
      clawbackPostgresCredits(pool, reclaim, now),
    ])
    await expirePostgresAccount(pool, 'u', '2101-01-01')
    await balance(pool, 1)
    expect((await pool.query("SELECT delta FROM credit_ledger WHERE reason='expire'")).rows).toEqual([{ delta: -4 }])
  })
})

test('优先订单批次，重复业务键整体回滚，余额不足仍记实际量及零流水', async () => {
  await scenario(async pool => {
    await grant(pool, 'early', 5, '2110-01-01')
    await grant(pool, 'o', 4)
    await clawbackPostgresCredits(pool, reclaim, now)
    await balance(pool, 3)
    expect((await pool.query('SELECT ref_id,remaining FROM credit_grants ORDER BY ref_id')).rows).toEqual([{ ref_id: 'early', remaining: 3 }, { ref_id: 'o', remaining: 0 }])
    expect((await pool.query('SELECT SUM(amount)::integer AS total FROM credit_allocations')).rows).toEqual([{ total: 6 }])
    await expect(clawbackPostgresCredits(pool, reclaim, now)).rejects.toMatchObject({ code: '23505', constraint: 'credit_ledger_idempotency_key_key' })
    await balance(pool, 3)
    await clawbackPostgresCredits(pool, { ...reclaim, idempotencyKey: 'rest' }, now)
    await clawbackPostgresCredits(pool, { ...reclaim, idempotencyKey: 'zero' }, now)
    await balance(pool, 0)
    expect((await pool.query("SELECT delta FROM credit_ledger WHERE idempotency_key='zero'")).rows).toEqual([{ delta: 0 }])
  })
})

test('只回收订阅来源，先处理已到期批次；回收后再到期只扣剩余', async () => {
  await scenario(async pool => {
    await grant(pool, 'dead', 2, '2090-01-01')
    await grant(pool, 'o', 4, '2110-01-01')
    await grant(pool, 'unrelated', 8)
    await clawbackPostgresCredits(pool, { ...reclaim, maxAmount: 2, onlyPreferred: true }, now)
    await balance(pool, 10)
    await expirePostgresAccount(pool, 'u', '2120-01-01')
    await expirePostgresAccount(pool, 'u', '2121-01-01')
    await balance(pool, 8)
    expect((await pool.query("SELECT delta FROM credit_ledger WHERE reason='expire' ORDER BY delta")).rows).toEqual([{ delta: -2 }, { delta: -2 }])
    await clawbackPostgresCredits(pool, { ...reclaim, onlyPreferred: true, idempotencyKey: 'empty-preferred' }, now)
    await balance(pool, 8)
  })
})

test('未知约束及后续业务失败回滚到期、回收、流水和分摊', async () => {
  await scenario(async pool => {
    await grant(pool, 'dead', 2, '2090-01-01')
    await grant(pool, 'o', 8)
    await pool.query("ALTER TABLE credit_ledger ADD CONSTRAINT reject_refund CHECK (reason<>'order_refund')")
    await expect(clawbackPostgresCredits(pool, reclaim, now)).rejects.toMatchObject({ code: '23514', constraint: 'reject_refund', stack: expect.any(String) })
    await balance(pool, 10)
    await pool.query('ALTER TABLE credit_ledger DROP CONSTRAINT reject_refund')
    await pool.query('ALTER TABLE credit_ledger ADD CONSTRAINT unknown_note UNIQUE (note)')
    await pool.query("UPDATE credit_ledger SET note='already used' WHERE idempotency_key='order:o'")
    await expect(clawbackPostgresCredits(pool, { ...reclaim, note: 'already used' }, now))
      .rejects.toMatchObject({ code: '23505', constraint: 'unknown_note', stack: expect.any(String) })
    await balance(pool, 10)
    const failure = new Error('business failed')
    await expect(withPostgresAccountTransaction(pool, ['u'], async db => {
      await applyPostgresClawback(db, reclaim, now)
      throw failure
    })).rejects.toBe(failure)
    await balance(pool, 10)
    expect((await pool.query('SELECT * FROM credit_allocations')).rows).toEqual([])
    expect((await pool.query("SELECT * FROM credit_ledger WHERE reason IN ('expire','order_refund')")).rows).toEqual([])
  })
})

test('订阅仅当前订单、账户和周期匹配时对齐最新有效批次', async () => {
  await scenario(async pool => {
    await grant(pool, 'o', 4, '2110-01-01')
    await postPostgresLedger(pool, { userId: 'u', delta: 2, reason: 'subscription', refId: 'o', idempotencyKey: 'renewal:o', expiresAt: '2109-01-01' })
    await pool.query(`INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,credits_per_month,amount_cents,currency,status,current_order_id,current_period_start,current_period_end,created_at,updated_at)
      VALUES ('s','u','mock','ps','p','month',4,100,'USD','active','o','start','end',$1,$1)`, [now])
    const entry = { kind: 'alignSubscriptionGrant' as const, userId: 'u', subscriptionId: 's', orderId: 'o', periodStart: 'start', periodEnd: 'end', expiresAt: '2111-01-01', now }
    for (const extra of [{ orderId: 'wrong' }, { periodStart: 'wrong' }, { periodEnd: 'wrong' }, { userId: 'other' }]) {
      await withPostgresAccountTransaction(pool, ['u','other'], db => alignPostgresSubscriptionGrant(db, { ...entry, ...extra }))
      expect((await pool.query('SELECT expires_at FROM credit_grants ORDER BY expires_at')).rows).toEqual([{ expires_at: '2109-01-01' }, { expires_at: '2110-01-01' }])
    }
    await withPostgresAccountTransaction(pool, ['u'], db => alignPostgresSubscriptionGrant(db, entry))
    expect((await pool.query('SELECT expires_at FROM credit_grants ORDER BY expires_at')).rows).toEqual([{ expires_at: '2109-01-01' }, { expires_at: '2111-01-01' }])
    await balance(pool, 6)
    await expirePostgresAccount(pool, 'u', '2111-01-01')
    await balance(pool, 0)
  })
})


test('已到期批次原路退款后可再次作废，每次仅作废本次恢复量', async () => {
  await scenario(async pool => {
    await grant(pool, 'o', 5, '2090-01-01')
    await postPostgresLedger(pool, { userId: 'u', delta: -3, reason: 'generation', idempotencyKey: 'generation:g' })
    await pool.query(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,status,provider,created_at,updated_at)
      VALUES ('g','u','t','d',5,3,'upload','processing','mock',$1,$1)`, [now])
    await expirePostgresAccount(pool, 'u', now)
    await balance(pool, 0)
    await refundPostgresGeneration(pool, { userId: 'u', generationId: 'g', note: 'failed', now })
    await balance(pool, 3)
    await expirePostgresAccount(pool, 'u', '2101-01-01')
    await expirePostgresAccount(pool, 'u', '2102-01-01')
    await balance(pool, 0)
    expect((await pool.query("SELECT delta FROM credit_ledger WHERE reason='expire' ORDER BY delta")).rows).toEqual([{ delta: -3 }, { delta: -2 }])
  })
})
