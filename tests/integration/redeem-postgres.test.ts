import { expect, it } from 'vitest'
import { createPostgresRedeemStore } from '../../src/server/platform/database/postgres-redeem-store'
import { createBusinessHarness } from './business-harness'

const now = '2026-10-27T00:00:00.000Z'
/** 每例使用独立 PostgreSQL schema 和真实账户/兑换码。 */
async function setup(maxUses = 1) {
  const h = await createBusinessHarness('postgres')
  await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('a','a@example.com','2026-01-01'),('b','b@example.com','2026-01-01')")
  await h.database.execute(`INSERT INTO redeem_codes(code,batch_id,credits,max_uses,credit_valid_days,note,created_by,created_at)
    VALUES ('LAUNCH2026','batch',17,$1,7,'活动','admin',$2)`, [maxUses,now])
  return { ...h, store: createPostgresRedeemStore(h.pool!) }
}
it('原生兑换共同写入使用记录、次数、余额流水与有效期批次', async () => {
  const h = await setup()
  try {
    expect(await h.store.redeem({ userId: 'a', code: 'LAUNCH2026', now })).toEqual({ credits: 17, expiresAt: '2026-11-03T00:00:00.000Z' })
    expect(await h.database.query('SELECT used_count FROM redeem_codes')).toEqual([{ used_count: 1 }])
    expect(await h.database.query('SELECT code,user_id FROM redeem_uses')).toEqual([{ code: 'LAUNCH2026', user_id: 'a' }])
    expect(await h.database.query('SELECT delta,idempotency_key,note FROM credit_ledger')).toEqual([{ delta: 17, idempotency_key: 'redeem:LAUNCH2026:a', note: 'batch' }])
    expect(await h.database.query('SELECT remaining,expires_at FROM credit_grants')).toEqual([{ remaining: 17, expires_at: '2026-11-03T00:00:00.000Z' }])
    expect(await h.database.first("SELECT credits FROM users WHERE id='a'")).toEqual({ credits: 17 })
  } finally { await h.close() }
})
it.each(['last-slot','same-user'] as const)('并发 %s 只写一份兑换，失败原因准确', async mode => {
  const h = await setup(mode === 'same-user' ? 10 : 1)
  try {
    const results = await Promise.allSettled(['a',mode === 'same-user' ? 'a' : 'b'].map(userId => h.store.redeem({ userId, code: 'LAUNCH2026', now })))
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.find(r => r.status === 'rejected')).toMatchObject({ reason: { status: 409, code: mode === 'same-user' ? 'already_redeemed' : 'code_used_up' } })
    expect(await h.database.query('SELECT delta FROM credit_ledger')).toEqual([{ delta: 17 }])
    expect(await h.database.query('SELECT remaining FROM credit_grants')).toEqual([{ remaining: 17 }])
    expect(await h.database.query('SELECT used_count FROM redeem_codes')).toEqual([{ used_count: 1 }])
    expect(await h.database.query('SELECT code FROM redeem_uses')).toHaveLength(1)
    expect(await h.database.query('SELECT credits FROM users ORDER BY credits')).toEqual([{ credits: 0 },{ credits: 17 }])
  } finally { await h.close() }
})
/** 确认原生事务确实等待指定行锁，才提交资格变更。 */
async function waitBlocked(h: Awaited<ReturnType<typeof setup>>, pid: number) {
  for (let i = 0; i < 200; i++) {
    if ((await h.pool!.query('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Redemption did not wait for the expected database lock')
}
it.each(['disabled','deadline','configuration','used'] as const)('兑换码行锁等待后重读 %s，不使用旧资格', async change => {
  const h = await setup(), blocker = await h.pool!.connect()
  let pending: Promise<unknown> | undefined
  try {
    await blocker.query('BEGIN')
    await blocker.query("SELECT code FROM redeem_codes WHERE code='LAUNCH2026' FOR UPDATE")
    const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    pending = h.store.redeem({ userId: 'a', code: 'LAUNCH2026', now }).then(value => ({ value }), error => ({ error }))
    await waitBlocked(h, pid)
    const patch = { disabled: "disabled_at='2026-10-26'", deadline: `expires_at='${now}'`,
      configuration: "credits=29,credit_valid_days=2,batch_id='updated-batch'", used: 'used_count=1' }[change]
    await blocker.query(`UPDATE redeem_codes SET ${patch} WHERE code='LAUNCH2026'`)
    await blocker.query('COMMIT')
    if (change === 'configuration') {
      expect(await pending).toEqual({ value: { credits: 29, expiresAt: '2026-10-29T00:00:00.000Z' } })
      expect(await h.database.query('SELECT delta,note FROM credit_ledger')).toEqual([{ delta: 29, note: 'updated-batch' }])
      expect(await h.database.query('SELECT amount,remaining FROM credit_grants')).toEqual([{ amount: 29, remaining: 29 }])
    } else {
      expect(await pending).toMatchObject({ error: { code: change === 'used' ? 'code_used_up' : 'invalid_code' } })
      expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
      expect(await h.database.query('SELECT * FROM redeem_uses')).toEqual([])
    }
  } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await pending; await h.close() }
})
it('账户锁等待期间更新奖励配置，同样在锁齐后读取', async () => {
  const h = await setup(), blocker = await h.pool!.connect()
  let pending: Promise<unknown> | undefined
  try {
    await blocker.query('BEGIN')
    await blocker.query("SELECT id FROM users WHERE id='a' FOR UPDATE")
    const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    pending = h.store.redeem({ userId: 'a', code: 'LAUNCH2026', now })
    await waitBlocked(h, pid)
    await blocker.query("UPDATE redeem_codes SET credits=31,credit_valid_days=NULL")
    await blocker.query('COMMIT')
    expect(await pending).toEqual({ credits: 31, expiresAt: null })
    expect(await h.database.query('SELECT delta FROM credit_ledger')).toEqual([{ delta: 31 }])
  } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await pending; await h.close() }
})
it.each(['check','unique'] as const)('未知账务尾 %s 保留原始错误对象，次数、使用记录与全部账务回滚', async fault => {
  const h = await setup()
  let original: unknown
  try {
    if (fault === 'check') await h.database.execute('ALTER TABLE credit_grants ADD CONSTRAINT unknown_redeem_check CHECK(amount=0)')
    else {
      await h.database.execute("INSERT INTO credit_ledger(id,user_id,delta,reason,idempotency_key,note,created_at) VALUES ('other','b',0,'admin_adjust','other','batch','2026-01-01')")
      await h.database.execute('CREATE UNIQUE INDEX unknown_redeem_note ON credit_ledger(note)')
    }
    // 仅观察真实驱动错误，不替换 SQL 或业务行为，证明适配器没有包装或吞错。
    const pool = { async connect() {
      const client = await h.pool!.connect()
      return new Proxy(client, { get(target, property) {
        if (property === 'query') return async (...args: unknown[]) => {
          try { return await Reflect.apply(target.query,target,args) } catch (error) { original = error; throw error }
        }
        const value = Reflect.get(target,property)
        return typeof value === 'function' ? value.bind(target) : value
      } })
    } }
    const error = await createPostgresRedeemStore(pool).redeem({ userId: 'a', code: 'LAUNCH2026', now }).catch(error => error)
    expect(error).toBe(original)
    expect(error).toMatchObject({ code: fault === 'check' ? '23514' : '23505', constraint: fault === 'check' ? 'unknown_redeem_check' : 'unknown_redeem_note' })
    expect(error.stack).toBeTruthy()
    expect(await h.database.query('SELECT used_count FROM redeem_codes')).toEqual([{ used_count: 0 }])
    expect(await h.database.query('SELECT * FROM redeem_uses')).toEqual([])
    expect(await h.database.query("SELECT * FROM credit_ledger WHERE user_id='a'")).toEqual([])
    expect(await h.database.query('SELECT * FROM credit_grants')).toEqual([])
    expect(await h.database.first("SELECT credits FROM users WHERE id='a'")).toEqual({ credits: 0 })
  } finally { await h.close() }
})
it('不存在、已过截止及停用码优先返回 invalid_code，不发生兑换', async () => {
  const h = await setup()
  try {
    await expect(h.store.redeem({ userId: 'a', code: 'MISSING', now })).rejects.toMatchObject({ status: 400, code: 'invalid_code' })
    await h.store.redeem({ userId: 'a', code: 'LAUNCH2026', now })
    await h.database.execute("UPDATE redeem_codes SET disabled_at='2026-10-26'")
    await expect(h.store.redeem({ userId: 'a', code: 'LAUNCH2026', now })).rejects.toMatchObject({ status: 400, code: 'invalid_code' })
    expect(await h.database.query('SELECT used_count FROM redeem_codes')).toEqual([{ used_count: 1 }])
  } finally { await h.close() }
})
