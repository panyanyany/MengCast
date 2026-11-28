import { expect, it } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { createD1RedeemStore } from '../../src/server/platform/database/d1-redeem-store'

const now = '2026-10-27T00:00:00.000Z'
const command = { userId: 'buyer', code: 'CODE2026', now }
/** 使用真实 SQLite D1 shim 及既有迁移，不模拟领域存储。 */
async function setup() {
  const h = await createBusinessHarness('d1')
  await h.seed({ userId: 'buyer', orderId: 'order', generationId: 'generation' })
  await h.seed({ userId: 'other', orderId: 'other-order', generationId: 'other-generation' })
  await h.database.execute("INSERT INTO redeem_codes(code,batch_id,credits,max_uses,credit_valid_days,note,created_by,created_at) VALUES ('CODE2026','batch',10,2,3,'note','buyer','2026-01-01')")
  return { ...h, store: createD1RedeemStore(h.d1!) }
}
it('兑换使用、计数、余额与积分批次共同提交', async () => {
  const h = await setup()
  try {
    expect(await h.store.redeem(command)).toEqual({ credits: 10, expiresAt: '2026-10-30T00:00:00.000Z' })
    expect(await h.read({ userId: 'buyer', orderId: 'order', generationId: 'generation' })).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
    expect(await h.database.query('SELECT used_count FROM redeem_codes')).toEqual([{ used_count: 1 }])
    expect(await h.database.query('SELECT * FROM redeem_uses')).toEqual([{ code: 'CODE2026', user_id: 'buyer', created_at: now }])
    expect(await h.database.query('SELECT idempotency_key,note FROM credit_ledger')).toEqual([{ idempotency_key: 'redeem:CODE2026:buyer', note: 'batch' }])
  } finally { await h.close() }
})

it.each(['sameUser', 'lastSlot'] as const)('真实并发 %s 只成功一次，不重复记账或超领', async mode => {
  const h = await setup()
  try {
    if (mode === 'lastSlot') await h.database.execute('UPDATE redeem_codes SET max_uses=1')
    const results = await Promise.allSettled([h.store.redeem(command), h.store.redeem({ ...command, userId: mode === 'lastSlot' ? 'other' : 'buyer' })])
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.find(r => r.status === 'rejected')).toMatchObject({ reason: { code: mode === 'lastSlot' ? 'code_used_up' : 'already_redeemed' } })
    expect(await h.database.query('SELECT used_count FROM redeem_codes')).toEqual([{ used_count: 1 }])
    expect(await h.database.query('SELECT delta FROM credit_ledger')).toEqual([{ delta: 10 }])
    expect(await h.database.query('SELECT remaining FROM credit_grants')).toEqual([{ remaining: 10 }])
  } finally { await h.close() }
})
it.each(['credits', 'validDays', 'batch', 'maxUses', 'disabled', 'expiry', 'usedCount'] as const)('真实提交前 %s 变化必须重规划', async field => {
  const h = await setup()
  try {
    const batch = h.d1!.batch.bind(h.d1!)
    let first = true
    h.d1!.batch = async statements => {
      if (statements.length > 2 && first) {
        first = false
        const patch = { credits: 'credits=25', validDays: 'credit_valid_days=7', batch: "batch_id='new-batch'", maxUses: 'max_uses=1', disabled: "disabled_at='2026-10-01'", expiry: "expires_at='2026-10-01'", usedCount: 'used_count=2' }[field]
        await h.database.execute(`UPDATE redeem_codes SET ${patch}`)
      }
      return batch(statements)
    }
    const result = h.store.redeem(command)
    if (field === 'disabled' || field === 'expiry' || field === 'usedCount') {
      await expect(result).rejects.toMatchObject({ code: field === 'usedCount' ? 'code_used_up' : 'invalid_code' })
      expect(await h.database.query('SELECT * FROM redeem_uses')).toEqual([])
      expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
    } else {
      expect(await result).toEqual({ credits: field === 'credits' ? 25 : 10, expiresAt: field === 'validDays' ? '2026-11-03T00:00:00.000Z' : '2026-10-30T00:00:00.000Z' })
      expect(await h.database.query('SELECT delta,note FROM credit_ledger')).toEqual([{ delta: field === 'credits' ? 25 : 10, note: field === 'batch' ? 'new-batch' : 'batch' }])
      expect(await h.database.query('SELECT used_count FROM redeem_codes')).toEqual([{ used_count: 1 }])
    }
  } finally { await h.close() }
})
it('无限有效期正确，重复错误优先于次数用尽，失效错误优先于重复', async () => {
  const h = await setup()
  try {
    await h.database.execute('UPDATE redeem_codes SET credit_valid_days=NULL,max_uses=1')
    expect(await h.store.redeem(command)).toEqual({ credits: 10, expiresAt: null })
    await expect(h.store.redeem(command)).rejects.toMatchObject({ code: 'already_redeemed' })
    await h.database.execute("UPDATE redeem_codes SET disabled_at='2026-10-01'")
    await expect(h.store.redeem(command)).rejects.toMatchObject({ code: 'invalid_code' })
    await expect(h.store.redeem({ ...command, code: 'MISSING' })).rejects.toMatchObject({ code: 'invalid_code' })
  } finally { await h.close() }
})
it.each(['grant', 'tailCheck', 'unknownUnique', 'ledgerKey'] as const)('未知 %s 保留原异常且使用记录、计数和账务全部回滚', async fault => {
  const h = await setup()
  let original: unknown, writes = 0
  try {
    if (fault === 'grant') await h.database.execute("CREATE TRIGGER grant_failure BEFORE INSERT ON credit_grants BEGIN SELECT RAISE(ABORT,'CHECK constraint failed: unrelated_grant_failure'); END")
    if (fault === 'tailCheck') await h.database.execute('CREATE TABLE unknown_guard(ok INTEGER CONSTRAINT unknown_check CHECK(ok=1))')
    if (fault === 'unknownUnique') {
      await h.database.execute("INSERT INTO redeem_uses(code,user_id,created_at) VALUES ('CODE2026','other','2026-01-01')")
      await h.database.execute('CREATE UNIQUE INDEX unknown_use_created_at ON redeem_uses(created_at)')
      await h.database.execute(`UPDATE redeem_uses SET created_at='${now}'`)
    }
    if (fault === 'ledgerKey') await h.database.execute("INSERT INTO credit_ledger(id,user_id,delta,reason,idempotency_key,created_at) VALUES ('existing','buyer',0,'admin_adjust','redeem:CODE2026:buyer','2026-01-01')")
    const batch = h.d1!.batch.bind(h.d1!)
    h.d1!.batch = async statements => {
      try {
        if (statements.length > 2) {
          writes++
          if (fault === 'tailCheck') return await batch([...statements,h.d1!.prepare('INSERT INTO unknown_guard(ok) VALUES (0)')])
        }
        return await batch(statements)
      } catch (error) { original = error; throw error }
    }
    const error = await h.store.redeem(command).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error); expect(error).toBe(original)
    expect(error).toHaveProperty('stack', expect.any(String)); expect(writes).toBe(1)
    expect(await h.database.query('SELECT used_count FROM redeem_codes')).toEqual([{ used_count: 0 }])
    expect(await h.database.query("SELECT * FROM redeem_uses WHERE user_id='buyer'")).toEqual([])
    expect(await h.database.query('SELECT * FROM credit_grants')).toEqual([])
    expect(await h.database.query('SELECT delta FROM credit_ledger')).toEqual(fault === 'ledgerKey' ? [{ delta: 0 }] : [])
    expect(await h.database.query('SELECT * FROM redeem_guard')).toEqual([])
    expect(await h.database.query("SELECT credits FROM users WHERE id='buyer'")).toEqual([{ credits: 0 }])
  } finally { await h.close() }
})
it('连续三次实际奖励快照竞争后停止，仍有效时保留原快照异常', async () => {
  const h = await setup()
  let writes = 0
  let original: unknown
  try {
    const batch = h.d1!.batch.bind(h.d1!)
    h.d1!.batch = async statements => {
      if (statements.length > 2) {
        writes++
        await h.database.execute('UPDATE redeem_codes SET credits=credits+1')
        try {
          return await batch(statements)
        } catch (error) {
          original = error
          throw error
        }
      }
      return batch(statements)
    }
    const error = await h.store.redeem(command).catch((caught: unknown) => caught)
    expect(error).toBe(original)
    expect(error).toHaveProperty('message', 'CHECK constraint failed: redeem_snapshot_guard')
    expect(writes).toBe(3)
    expect(await h.database.query('SELECT * FROM redeem_uses')).toEqual([])
    expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
    expect(await h.database.query('SELECT used_count FROM redeem_codes')).toEqual([{ used_count: 0 }])
  } finally { await h.close() }
})
it('五位真实用户争三个名额，三轮竞争后失败者准确返回名额用尽', async () => {
  const h = await setup()
  try {
    await h.database.execute('UPDATE redeem_codes SET max_uses=3')
    await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('third','third@example.com','2026-01-01'),('fourth','fourth@example.com','2026-01-01'),('fifth','fifth@example.com','2026-01-01')")
    const batch = h.d1!.batch.bind(h.d1!)
    let reads = 0
    let release!: () => void
    let barrier = new Promise<void>(resolve => { release = resolve })
    h.d1!.batch = async <T = unknown>(statements: D1PreparedStatement[]) => {
      const result = await batch<T>(statements)
      if (statements.length === 2) {
        // 每轮真实快照均先读完再写，稳定复现 5→4→3 个并发资格规划。
        const current = barrier
        if ([5, 9, 12].includes(++reads)) {
          const unlock = release
          barrier = new Promise<void>(resolve => { release = resolve })
          unlock()
        }
        if (reads <= 12) await current
      }
      return result
    }
    const results = await Promise.allSettled(['buyer', 'other', 'third', 'fourth', 'fifth'].map(userId => h.store.redeem({ ...command, userId })))
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(3)
    const failures = results.filter(result => result.status === 'rejected')
    expect(failures).toHaveLength(2)
    for (const failure of failures) expect(failure).toMatchObject({ reason: { status: 409, code: 'code_used_up' } })
    expect(await h.database.query('SELECT used_count FROM redeem_codes')).toEqual([{ used_count: 3 }])
    expect(await h.database.query('SELECT delta FROM credit_ledger')).toEqual([{ delta: 10 }, { delta: 10 }, { delta: 10 }])
    expect(await h.database.query('SELECT remaining FROM credit_grants')).toEqual([{ remaining: 10 }, { remaining: 10 }, { remaining: 10 }])
  } finally { await h.close() }
})
it('第三轮冲突后的最终诊断读取失败，仍抛原 guard 对象', async () => {
  const h = await setup()
  let writes = 0
  let original: unknown
  try {
    const batch = h.d1!.batch.bind(h.d1!)
    h.d1!.batch = async statements => {
      if (statements.length > 2) {
        writes++
        await h.database.execute('UPDATE redeem_codes SET credits=credits+1')
        try {
          return await batch(statements)
        } catch (error) {
          original = error
          if (writes === 3) await h.database.execute('DROP TABLE redeem_codes')
          throw error
        }
      }
      return batch(statements)
    }
    const error = await h.store.redeem(command).catch((caught: unknown) => caught)
    expect(error).toBe(original)
    expect(error).toHaveProperty('message', 'CHECK constraint failed: redeem_snapshot_guard')
    expect(writes).toBe(3)
    expect(await h.database.query('SELECT * FROM redeem_uses')).toEqual([])
    expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
  } finally { await h.close() }
})
