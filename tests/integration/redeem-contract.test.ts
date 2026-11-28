import { describe, expect, it } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { redeemCode } from '../../src/server/platform/workers-redeem'
import type { BusinessBackend } from './business-harness'
import { createD1RedeemStore } from '../../src/server/platform/database/d1-redeem-store'
import { createPostgresRedeemStore } from '../../src/server/platform/database/postgres-redeem-store'
/** 真实数据库约束提供原驱动错误，不能由业务层误译为名额耗尽。 */
it('旧 D1 入口遇实际未知 CHECK 应保留原始异常对象', async () => {
  const h = await createBusinessHarness('d1')
  let original: unknown
  try {
    await h.seed({ userId: 'buyer', orderId: 'order', generationId: 'generation' })
    await h.database.execute("INSERT INTO redeem_codes(code,batch_id,credits,max_uses,note,created_by,created_at) VALUES ('CODE2026','batch',10,2,'note','buyer','2026-01-01')")
    await h.database.execute('CREATE TABLE unknown_redeem_check(ok INTEGER CONSTRAINT unrelated_redeem_failure CHECK(ok=1))')
    await h.database.execute('CREATE TRIGGER grant_failure BEFORE INSERT ON credit_grants BEGIN INSERT INTO unknown_redeem_check(ok) VALUES (0); END')
    const batch = h.d1!.batch.bind(h.d1!)
    h.d1!.batch = async statements => { try { return await batch(statements) } catch (error) { original = error; throw error } }
    const error = await redeemCode(h.d1!, 'buyer', 'CODE2026').catch((e: unknown) => e)
    expect(original).toBeInstanceOf(Error)
    expect(error).toBe(original)
    expect(await h.database.query('SELECT used_count FROM redeem_codes')).toEqual([{ used_count: 0 }])
    expect(await h.database.query('SELECT * FROM redeem_uses')).toEqual([])
    expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
  } finally { await h.close() }
})


/** 每个公共入口场景装配对应原生能力，两位账户各自拥有独立账务。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  await h.seed({ userId: 'buyer', orderId: 'order', generationId: 'generation' })
  await h.seed({ userId: 'other', orderId: 'other-order', generationId: 'other-generation' })
  await h.database.execute("INSERT INTO redeem_codes(code,batch_id,credits,max_uses,credit_valid_days,note,created_by,created_at) VALUES ('CODE2026','batch',10,2,3,'note','buyer','2026-01-01')")
  const store = backend === 'd1' ? createD1RedeemStore(h.d1!) : createPostgresRedeemStore(h.pool!)
  return { ...h, store }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} 公共兑换入口`, () => {
  it('两账户独立兑换，重复不增发，幂等键及原子账务一致', async () => {
    const h = await setup(backend)
    try {
      const before = Date.now()
      const first = await redeemCode(h.store, 'buyer', 'CODE2026')
      expect(first.credits).toBe(10)
      expect(Date.parse(first.expiresAt!)).toBeGreaterThanOrEqual(before + 3 * 86400_000)
      await expect(redeemCode(h.store, 'buyer', 'CODE2026')).rejects.toMatchObject({ code: 'already_redeemed' })
      await redeemCode(h.store, 'other', 'CODE2026')
      expect(await h.read({ userId: 'buyer', orderId: 'order', generationId: 'generation' })).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
      expect(await h.read({ userId: 'other', orderId: 'other-order', generationId: 'other-generation' })).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
      expect(await h.database.query('SELECT used_count FROM redeem_codes')).toEqual([{ used_count: 2 }])
      expect(await h.database.query('SELECT idempotency_key FROM credit_ledger ORDER BY idempotency_key')).toEqual([{ idempotency_key: 'redeem:CODE2026:buyer' }, { idempotency_key: 'redeem:CODE2026:other' }])
    } finally { await h.close() }
  })
  it('最后名额并发只成功一次', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('UPDATE redeem_codes SET max_uses=1')
      const results = await Promise.allSettled([redeemCode(h.store, 'buyer', 'CODE2026'), redeemCode(h.store, 'other', 'CODE2026')])
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
      expect(results.find(r => r.status === 'rejected')).toMatchObject({ reason: { code: 'code_used_up' } })
      expect(await h.database.query('SELECT delta FROM credit_ledger')).toEqual([{ delta: 10 }])
      expect(await h.database.query('SELECT used_count FROM redeem_codes')).toEqual([{ used_count: 1 }])
    } finally { await h.close() }
  })
  it('未知真实唯一约束保持驱动错误，使用和计数不半提交', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('CREATE UNIQUE INDEX unrelated_redeem_reason ON credit_ledger(reason)')
      await redeemCode(h.store, 'buyer', 'CODE2026')
      const error = await redeemCode(h.store, 'other', 'CODE2026').catch((e: unknown) => e)
      expect(error).toBeInstanceOf(Error)
      expect(error).toHaveProperty('stack', expect.any(String))
      if (backend === 'postgres') expect(error).toMatchObject({ code: '23505', constraint: 'unrelated_redeem_reason' })
      else expect(error).toHaveProperty('message', 'UNIQUE constraint failed: credit_ledger.reason')
      expect(await h.database.query("SELECT * FROM redeem_uses WHERE user_id='other'")).toEqual([])
      expect(await h.database.query('SELECT used_count FROM redeem_codes')).toEqual([{ used_count: 1 }])
      expect(await h.database.query("SELECT credits FROM users WHERE id='other'")).toEqual([{ credits: 0 }])
    } finally { await h.close() }
  })
  it('失效优先于重复，缺失码保持invalid_code', async () => {
    const h = await setup(backend)
    try {
      await redeemCode(h.store, 'buyer', 'CODE2026')
      await h.database.execute("UPDATE redeem_codes SET disabled_at='2026-01-01'")
      await expect(redeemCode(h.store, 'buyer', 'CODE2026')).rejects.toMatchObject({ code: 'invalid_code' })
      await expect(redeemCode(h.store, 'buyer', 'MISSING')).rejects.toMatchObject({ code: 'invalid_code' })
    } finally { await h.close() }
  })
})
it('兼容 D1 入口在实际提交前奖励变化，按新配置重规划', async () => {
  const h = await setup('d1')
  try {
    let first = true
    const batch = h.d1!.batch.bind(h.d1!)
    h.d1!.batch = async statements => {
      if (statements.length > 2 && first) { first = false; await h.database.execute("UPDATE redeem_codes SET credits=25,batch_id='new-batch'") }
      return batch(statements)
    }
    expect(await redeemCode(h.d1!, 'buyer', 'CODE2026')).toMatchObject({ credits: 25 })
    expect(await h.database.query('SELECT delta,note FROM credit_ledger')).toEqual([{ delta: 25, note: 'new-batch' }])
    expect(await h.database.query('SELECT remaining FROM credit_grants')).toEqual([{ remaining: 25 }])
  } finally { await h.close() }
})
