import { expect, it } from 'vitest'
import { deletedEmailHash } from '../../src/server/auth'
import { ledgerStatements } from '../../src/server/credits'
import { createD1AccountDeletionStore } from '../../src/server/platform/database/d1-account-deletion-store'
import { createBusinessHarness } from './business-harness'

/** 命令时间独立于系统时钟，真实到期批次必须先作废，不能被注销回收吞并。 */
it('D1注销按可信命令时间作废10再回收10，流水与分配一致', async () => {
  const h = await createBusinessHarness('d1')
  const now = '2035-02-11T12:00:00.000Z'
  const posted = '2020-01-01T00:00:00.000Z'
  try {
    expect(new Date().toISOString()).not.toBe(now)
    await h.database.execute("INSERT INTO users(id,email,name,google_sub,created_at) VALUES ('owner','owner@example.com','原姓名','google-owner',?)", [posted])
    for (const [key, expiresAt] of [['expired', '2030-01-01T00:00:00.000Z'], ['available', '2040-01-01T00:00:00.000Z']]) {
      await h.d1!.batch(ledgerStatements(h.d1!, { userId: 'owner', delta: 10, reason: 'purchase',
        refId: key, idempotencyKey: key, expiresAt }, posted))
    }
    await h.database.execute("INSERT INTO sessions(id,user_id,created_at,expires_at) VALUES ('session','owner',?,?)", [posted, now])
    const store = createD1AccountDeletionStore(h.d1!)
    const identity = await store.preflight('owner')
    expect(identity).toEqual({ id: 'owner', email: 'owner@example.com', google_sub: 'google-owner', status: 'active' })
    const emailHash = await deletedEmailHash({ SESSION_SECRET: 'deletion-clock-secret' }, identity.email)
    await store.commit({ expected: identity, emailHash, now })
    const grants = await h.database.query<{ id: string; ref_id: string; remaining: number }>('SELECT id,ref_id,remaining FROM credit_grants ORDER BY ref_id')
    expect(grants).toEqual([
      { id: expect.stringMatching(/^grt_/), ref_id: 'available', remaining: 0 },
      { id: expect.stringMatching(/^grt_/), ref_id: 'expired', remaining: 0 },
    ])
    // 批次随机ID仅用于核对其稳定作废键；业务时间、金额与原因全部独立列出。
    expect(await h.database.query('SELECT delta,reason,idempotency_key,created_at FROM credit_ledger ORDER BY reason,idempotency_key')).toEqual([
      { delta: -10, reason: 'account_deleted', idempotency_key: 'account_deleted:owner', created_at: now },
      { delta: -10, reason: 'expire', idempotency_key: `expire:${grants[1].id}:${now}`, created_at: now },
      { delta: 10, reason: 'purchase', idempotency_key: 'available', created_at: posted },
      { delta: 10, reason: 'purchase', idempotency_key: 'expired', created_at: posted },
    ])
    expect(await h.database.query(`SELECT a.ledger_key,g.ref_id,a.amount FROM credit_allocations a
      JOIN credit_grants g ON g.id=a.grant_id`)).toEqual([{ ledger_key: 'account_deleted:owner', ref_id: 'available', amount: 10 }])
    expect(await h.database.first('SELECT credits,email,name,google_sub,status FROM users')).toEqual({ credits: 0,
      email: 'deleted+owner@deleted.invalid', name: null, google_sub: null, status: 'deleted' })
    expect(await h.database.first('SELECT SUM(delta) AS total FROM credit_ledger')).toEqual({ total: 0 })
    expect(await h.database.first('SELECT SUM(remaining) AS total FROM credit_grants')).toEqual({ total: 0 })
    expect(await h.database.query('SELECT * FROM deleted_accounts')).toEqual([{ email_hash: emailHash, deleted_at: now }])
    expect(await h.database.query('SELECT * FROM sessions')).toEqual([])
  } finally { await h.close() }
})
