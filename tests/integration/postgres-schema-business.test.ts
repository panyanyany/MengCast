import { expect, test } from 'vitest'
import { migratePostgres } from '../../scripts/migrate-postgres.ts'
import { createPostgresHarness } from './postgres-harness'

/** 独立 schema 中核对持久化账务；失败查询不进入显式事务，避免遮盖后续约束身份。 */
async function withBusiness(run: (client: import('pg').PoolClient) => Promise<void>) {
  const db = await createPostgresHarness()
  const client = await db.pool.connect()
  try {
    await migratePostgres(client)
    await client.query("INSERT INTO users(id,email,created_at) VALUES ('u','u@example.com','now'),('v','v@example.com','now')")
    await run(client)
  } finally { client.release(); await db.close() }
}

test('账务余额、批次和流水可核对，幂等及分配约束保留精确身份', async () => {
  await withBusiness(async (client) => {
    await client.query('BEGIN')
    await client.query("INSERT INTO credit_grants(id,user_id,source,amount,remaining,created_at) VALUES ('grant','u','purchase',20,13,'now')")
    await client.query(`INSERT INTO credit_ledger(id,user_id,delta,reason,idempotency_key,created_at)
      VALUES ('purchase','u',20,'purchase','order:o','now'),('debit','u',-7,'generation','generation:g','now')`)
    await client.query("INSERT INTO credit_allocations(ledger_key,grant_id,amount) VALUES ('generation:g','grant',7)")
    await client.query("UPDATE users SET credits=13 WHERE id='u'")
    await client.query('COMMIT')
    expect((await client.query(`SELECT u.credits, (SELECT sum(remaining)::integer FROM credit_grants WHERE user_id=u.id) AS remaining,
      (SELECT sum(delta)::integer FROM credit_ledger WHERE user_id=u.id) AS ledger FROM users u WHERE id='u'`)).rows)
      .toEqual([{ credits: 13, remaining: 13, ledger: 13 }])
    await expect(client.query(`INSERT INTO credit_ledger(id,user_id,delta,reason,idempotency_key,created_at)
      VALUES ('repeat','u',20,'purchase','order:o','now')`)).rejects.toMatchObject({ code: '23505', table: 'credit_ledger', constraint: 'credit_ledger_idempotency_key_key' })
    await expect(client.query("INSERT INTO credit_allocations VALUES ('generation:g','grant',7)"))
      .rejects.toMatchObject({ code: '23505', constraint: 'credit_allocations_pkey' })
    await expect(client.query("INSERT INTO credit_allocations VALUES ('other','missing',1)"))
      .rejects.toMatchObject({ code: '23503', constraint: 'credit_allocations_grant_id_fkey' })
    await expect(client.query("UPDATE credit_grants SET remaining=21 WHERE id='grant'"))
      .rejects.toMatchObject({ code: '23514', constraint: 'credit_grants_remaining_check' })
    await client.query('BEGIN')
    await client.query("UPDATE users SET credits=12 WHERE id='u'")
    await expect(client.query("INSERT INTO credit_allocations VALUES ('bad','grant',0)"))
      .rejects.toMatchObject({ code: '23514', constraint: 'credit_allocations_amount_check' })
    await client.query('ROLLBACK')
    expect((await client.query("SELECT credits FROM users WHERE id='u'")).rows).toEqual([{ credits: 13 }])
    await client.query("DELETE FROM users WHERE id='u'")
    expect((await client.query('SELECT * FROM credit_grants')).rowCount).toBe(0)
    expect((await client.query('SELECT * FROM credit_ledger')).rowCount).toBe(0)
    expect((await client.query('SELECT * FROM credit_allocations')).rowCount).toBe(0)
  })
})

test('兑换次数、用户单次兑换和邀请唯一性遵守现有删除语义', async () => {
  await withBusiness(async (client) => {
    await client.query(`INSERT INTO redeem_codes(code,batch_id,credits,max_uses,note,created_by,created_at)
      VALUES ('CODE','batch',5,1,'campaign','admin','now')`)
    await client.query("INSERT INTO redeem_uses VALUES ('CODE','u','now')")
    await expect(client.query("INSERT INTO redeem_uses VALUES ('CODE','u','now')"))
      .rejects.toMatchObject({ code: '23505', constraint: 'redeem_uses_pkey' })
    await expect(client.query("UPDATE redeem_codes SET used_count=2"))
      .rejects.toMatchObject({ code: '23514', constraint: 'redeem_codes_used_count_check' })
    await expect(client.query("DELETE FROM redeem_codes WHERE code='CODE'"))
      .rejects.toMatchObject({ code: '23503', constraint: 'redeem_uses_code_fkey' })
    await client.query("INSERT INTO referrals(invitee_id,inviter_id,reward_order_id,created_at) VALUES ('u','v','order','now')")
    await expect(client.query("INSERT INTO referrals(invitee_id,inviter_id,created_at) VALUES ('u','v','now')"))
      .rejects.toMatchObject({ code: '23505', constraint: 'referrals_pkey' })
    await expect(client.query("INSERT INTO referrals(invitee_id,inviter_id,reward_order_id,created_at) VALUES ('v','u','order','now')"))
      .rejects.toMatchObject({ code: '23505', constraint: 'referrals_reward_order_id_key' })
    await expect(client.query("UPDATE referrals SET inviter_id='missing'"))
      .rejects.toMatchObject({ code: '23503', constraint: 'referrals_inviter_id_fkey' })
    await expect(client.query('INSERT INTO referral_guard VALUES (0)'))
      .rejects.toMatchObject({ code: '23514', constraint: 'referral_claim_guard' })
    await expect(client.query('INSERT INTO credit_guard VALUES (0)'))
      .rejects.toMatchObject({ code: '23514', constraint: 'credit_allocation_guard' })
    await client.query("DELETE FROM users WHERE id='v'")
    expect((await client.query('SELECT * FROM referrals')).rowCount).toBe(0)
    await client.query("DELETE FROM users WHERE id='u'")
    expect((await client.query('SELECT * FROM redeem_uses')).rowCount).toBe(0)
    expect((await client.query('SELECT * FROM redeem_codes')).rowCount).toBe(1)
  })
})
