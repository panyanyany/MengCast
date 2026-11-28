import { expect, it } from 'vitest'
import { createD1AccountDeletionStore } from '../../src/server/platform/database/d1-account-deletion-store'
import { AccountDeletionConflictError } from '../../src/server/accounts/deletion-store'
import { ledgerStatements } from '../../src/server/credits'
import { createBusinessHarness } from './business-harness'

const now = '2026-10-27T00:00:00.000Z'
/** 真实 SQLite/D1 batch 提供回滚与跨用户隔离证据。 */
async function setup(balance = 17) {
  const h = await createBusinessHarness('d1')
  await h.seed({ userId: 'owner', orderId: 'order', generationId: 'generation' })
  await h.seed({ userId: 'other', orderId: 'other-order', generationId: 'other-generation' })
  await h.d1!.batch(ledgerStatements(h.d1!, { userId: 'owner', delta: balance, reason: 'admin_adjust', idempotencyKey: 'initial' }))
  await h.database.execute("UPDATE users SET google_sub='google',name='Owner',avatar_url='avatar' WHERE id='owner'")
  for (const id of ['owner', 'other']) {
    await h.database.execute("INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at) VALUES (?,?,?,'image/png',1,?)", [id,id,`uploads/${id}/image`,now])
    await h.database.execute("INSERT INTO sessions(id,user_id,expires_at,created_at) VALUES (?,?,?,?)", [id,id,'2099-01-01',now])
    await h.database.execute("INSERT INTO email_outbox(id,user_id,to_email,dedupe_key,template,next_attempt_at,created_at) VALUES (?,?,?,?,'test',?,?)", [id,id,`${id}@example.com`,id,now,now])
  }
  await h.database.execute("INSERT INTO sessions(id,user_id,expires_at,created_at) VALUES ('second','owner','2099-01-01',?)", [now])
  return { ...h, store: createD1AccountDeletionStore(h.d1!) }
}
it('注销将身份、全部余额及会话和本人业务数据共同清理，财务记录保留', async () => {
  const h = await setup(1_100_000_000)
  try {
    const expected = await h.store.preflight('owner')
    await h.store.commit({ expected, emailHash: 'owner-hash', now })
    expect(await h.database.first("SELECT email,google_sub,status,name,avatar_url,credits FROM users WHERE id='owner'"))
      .toEqual({ email: 'deleted+owner@deleted.invalid', google_sub: null, status: 'deleted', name: null, avatar_url: null, credits: 0 })
    expect(await h.read({ userId: 'owner', orderId: 'order', generationId: 'generation' })).toMatchObject({ balance: 0, ledger: 0, grants: 0, order: 'pending', generation: null })
    for (const table of ['generations','uploads','email_outbox','sessions']) {
      expect(await h.database.query(`SELECT user_id FROM ${table}`)).toEqual([{ user_id: 'other' }])
    }
    expect(await h.database.query("SELECT delta,idempotency_key FROM credit_ledger WHERE reason='account_deleted'"))
      .toEqual([{ delta: -1_100_000_000, idempotency_key: 'account_deleted:owner' }])
    expect(await h.database.query('SELECT * FROM deleted_accounts')).toEqual([{ email_hash: 'owner-hash', deleted_at: now }])
  } finally { await h.close() }
})
/** 多条订阅必须逐条满足停止续费条件，不能只检查最新一条。 */
async function subscription(h: Awaited<ReturnType<typeof setup>>, id: string, cancel: number, status = 'active') {
  await h.database.execute(`INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,
    credits_per_month,amount_cents,currency,status,cancel_at_period_end,created_at,updated_at)
    VALUES (?,'owner','mock',?,'plan','month',10,100,'USD',?,?,?,?)`, [id,id,status,cancel,id,now])
}
it('任何有效自动续费订阅均阻止注销；全部取消后允许并保留订阅', async () => {
  const h = await setup()
  try {
    await subscription(h, 'older', 0, 'past_due')
    await subscription(h, 'z-newest', 1)
    await expect(h.store.preflight('owner')).rejects.toMatchObject({ status: 409, code: 'subscription_active' })
    await h.database.execute("UPDATE subscriptions SET cancel_at_period_end=1 WHERE id='older'")
    await h.store.commit({ expected: await h.store.preflight('owner'), emailHash: 'hash', now })
    expect(await h.database.query('SELECT id FROM subscriptions ORDER BY id')).toEqual([{ id: 'older' },{ id: 'z-newest' }])
  } finally { await h.close() }
})
it.each(['email', 'sub', 'status', 'subscription'] as const)('预检后 %s 变化，批内断言拒绝旧注销计划且不清理', async change => {
  const h = await setup()
  try {
    const expected = await h.store.preflight('owner')
    const batch = h.d1!.batch.bind(h.d1!)
    h.d1!.batch = async statements => {
      if (change === 'subscription') await subscription(h, 'new-sub', 0)
      else await h.database.execute(`UPDATE users SET ${ { email: "email='changed@example.com'", sub: "google_sub='changed'", status: "status='banned'" }[change] } WHERE id='owner'`)
      return batch(statements)
    }
    await expect(h.store.commit({ expected, emailHash: 'hash', now })).rejects.toBeInstanceOf(AccountDeletionConflictError)
    for (const table of ['generations','uploads','email_outbox']) expect(await h.database.query(`SELECT user_id FROM ${table} WHERE user_id='owner'`)).toHaveLength(1)
    expect(await h.database.query("SELECT id FROM sessions WHERE user_id='owner'")).toHaveLength(2)
    expect(await h.database.query('SELECT * FROM deleted_accounts')).toEqual([])
    expect(await h.database.first("SELECT credits FROM users WHERE id='owner'")).toEqual({ credits: 17 })
  } finally { await h.close() }
})
it.each(['tail', 'check', 'unique'] as const)('未知 %s 故障保留原对象，身份、余额、媒体记录、两会话全部回滚', async fault => {
  const h = await setup()
  let original: unknown
  try {
    const expected = await h.store.preflight('owner')
    if (fault === 'tail') await h.database.execute("CREATE TRIGGER reject_session_delete BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT,'session_delete_failure'); END")
    if (fault === 'check') await h.database.execute("CREATE TABLE unexpected_guard(ok INTEGER CONSTRAINT unrelated_guard CHECK(ok=1))")
    if (fault === 'unique') await h.database.execute("CREATE UNIQUE INDEX unexpected_name ON users(email)")
    const batch = h.d1!.batch.bind(h.d1!)
    h.d1!.batch = async statements => {
      try {
        if (fault === 'check') return await batch([...statements,h.d1!.prepare('INSERT INTO unexpected_guard(ok) VALUES (0)')])
        if (fault === 'unique') return await batch([...statements,h.d1!.prepare("INSERT INTO users(id,email,created_at) VALUES ('collision','other@example.com','2026-01-01')")])
        return await batch(statements)
      } catch (error) { original = error; throw error }
    }
    const caught = await h.store.commit({ expected, emailHash: 'hash', now }).catch(error => error)
    expect(original).toBeInstanceOf(Error)
    expect(caught).toBe(original)
    expect(caught).not.toBeInstanceOf(AccountDeletionConflictError)
    expect(await h.database.first("SELECT email,status,credits FROM users WHERE id='owner'"))
      .toEqual({ email: 'owner@example.com', status: 'active', credits: 17 })
    for (const table of ['generations','uploads','email_outbox']) expect(await h.database.query(`SELECT user_id FROM ${table} WHERE user_id='owner'`)).toHaveLength(1)
    expect(await h.database.query("SELECT id FROM sessions WHERE user_id='owner'")).toHaveLength(2)
    expect(await h.database.query('SELECT * FROM deleted_accounts')).toEqual([])
    expect(await h.database.query("SELECT * FROM credit_ledger WHERE reason='account_deleted'")).toEqual([])
    expect(await h.read({ userId: 'owner', orderId: 'order', generationId: 'generation' })).toMatchObject({ balance: 17, ledger: 17, grants: 17 })
  } finally { await h.close() }
})
it('已有邮箱注销哈希只按该主键忽略，不重复写入；封禁和不存在账号不可预检', async () => {
  const h = await setup()
  try {
    await h.database.execute("INSERT INTO deleted_accounts(email_hash,deleted_at) VALUES ('hash','2026-01-01')")
    await h.store.commit({ expected: await h.store.preflight('owner'), emailHash: 'hash', now })
    expect(await h.database.query('SELECT * FROM deleted_accounts')).toEqual([{ email_hash: 'hash', deleted_at: '2026-01-01' }])
    await expect(h.store.preflight('owner')).rejects.toMatchObject({ status: 403, code: 'account_disabled' })
    await expect(h.store.preflight('missing')).rejects.toMatchObject({ status: 403, code: 'account_disabled' })
  } finally { await h.close() }
})
