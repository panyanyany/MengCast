import { expect, it } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { createPostgresCreditTransactions } from '../../src/server/platform/database/postgres-transactions'

const now = '2026-10-27T00:00:00.000Z'
const seed = { userId: 'owner', orderId: 'order', generationId: 'generation' }
/** 真实独立 PostgreSQL 同时保留本人财务记录和他人数据。 */
async function setup(balance = 17) {
  const h = await createBusinessHarness('postgres')
  await h.seed(seed)
  await h.seed({ userId: 'other', orderId: 'other-order', generationId: 'other-generation' })
  await createPostgresCreditTransactions(h.pool!).execute({ accountIds: ['owner'], steps: [{ kind: 'ledger', entry: { userId: 'owner', delta: balance, reason: 'admin_adjust', idempotencyKey: 'initial' } }] })
  await h.database.execute("UPDATE users SET google_sub='google',name='Owner',avatar_url='avatar' WHERE id='owner'")
  for (const id of ['owner', 'other']) {
    await h.database.execute("INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at) VALUES ($1,$1,$2,'image/png',1,$3)", [id,`uploads/${id}/image`,now])
    await h.database.execute("INSERT INTO sessions(id,user_id,expires_at,created_at) VALUES ($1,$1,'2099-01-01',$2)", [id,now])
    await h.database.execute("INSERT INTO email_outbox(id,user_id,to_email,dedupe_key,template,next_attempt_at,created_at) VALUES ($1,$1,$2,$1,'test',$3,$3)", [id,`${id}@example.com`,now])
  }
  await h.database.execute("INSERT INTO sessions(id,user_id,expires_at,created_at) VALUES ('second','owner','2099-01-01',$1)", [now])
  return { ...h, store: createPostgresAccountDeletionStore(h.pool!) }
}
it('注销原子清理本人数据与全部积分，保留财务和他人数据', async () => {
  const h = await setup(1_100_000_000)
  try {
    await h.store.commit({ expected: await h.store.preflight('owner'), emailHash: 'owner-hash', now })
    expect(await h.database.first("SELECT email,google_sub,status,name,avatar_url,credits FROM users WHERE id='owner'"))
      .toEqual({ email: 'deleted+owner@deleted.invalid', google_sub: null, status: 'deleted', name: null, avatar_url: null, credits: 0 })
    expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0, order: 'pending', generation: null })
    for (const table of ['generations','uploads','email_outbox','sessions']) expect(await h.database.query(`SELECT user_id FROM ${table}`)).toEqual([{ user_id: 'other' }])
    expect(await h.database.query("SELECT delta,idempotency_key FROM credit_ledger WHERE reason='account_deleted'"))
      .toEqual([{ delta: -1_100_000_000, idempotency_key: 'account_deleted:owner' }])
    expect(await h.database.query('SELECT * FROM deleted_accounts')).toEqual([{ email_hash: 'owner-hash', deleted_at: now }])
  } finally { await h.close() }
})

import { AccountDeletionConflictError } from '../../src/server/accounts/deletion-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import { sha256Hex } from '../../src/server/util'

/** 订阅种子保留全量历史，用于核对自动续费资格和注销后的财务留存。 */
async function subscription(h: Awaited<ReturnType<typeof setup>>, id: string, cancel: number, status = 'active') {
  await h.database.execute(`INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,
    credits_per_month,amount_cents,currency,status,cancel_at_period_end,created_at,updated_at)
    VALUES ($1,'owner','mock',$1,'plan','month',10,100,'USD',$2,$3,$1,$4)`, [id,status,cancel,now])
}
it('任何有效自动续费订阅阻止预检，全部取消后允许且保留订阅', async () => {
  const h = await setup()
  try {
    await subscription(h, 'older', 0, 'past_due'); await subscription(h, 'z-newest', 1)
    await expect(h.store.preflight('owner')).rejects.toMatchObject({ status: 409, code: 'subscription_active' })
    await h.database.execute("UPDATE subscriptions SET cancel_at_period_end=1 WHERE id='older'")
    await h.store.commit({ expected: await h.store.preflight('owner'), emailHash: 'hash', now })
    expect(await h.database.query('SELECT id FROM subscriptions ORDER BY id')).toEqual([{ id: 'older' }, { id: 'z-newest' }])
    await expect(h.store.preflight('owner')).rejects.toMatchObject({ code: 'account_disabled' })
    await expect(h.store.preflight('missing')).rejects.toMatchObject({ code: 'account_disabled' })
  } finally { await h.close() }
})
/** 等待真正的 PostgreSQL 锁阻塞，避免用时间推断事务已经取得旧快照。 */
async function waitBlocked(h: Awaited<ReturnType<typeof setup>>, pid: number) {
  for (let i = 0; i < 100; i++) {
    if ((await h.pool!.query('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount! > 0) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Expected real transaction lock wait')
}
it.each(['email', 'sub', 'status', 'subscription'] as const)('账户锁等待时 %s 变化拒绝陈旧注销', async change => {
  const h = await setup(), blocker = await h.pool!.connect()
  let pending: Promise<unknown> | undefined
  try {
    const expected = await h.store.preflight('owner')
    await blocker.query('BEGIN'); await blocker.query("SELECT id FROM users WHERE id='owner' FOR UPDATE")
    const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    pending = h.store.commit({ expected, emailHash: 'hash', now }).catch((e: unknown) => e)
    await waitBlocked(h, pid)
    if (change === 'subscription') {
      await blocker.query("INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,credits_per_month,amount_cents,currency,status,created_at,updated_at) VALUES ('new-sub','owner','mock','remote','plan','month',10,100,'USD','active','2026-01-01','2026-01-01')")
    } else await blocker.query(`UPDATE users SET ${{ email: "email='changed@example.com'", sub: "google_sub='changed'", status: "status='banned'" }[change]} WHERE id='owner'`)
    await blocker.query('COMMIT')
    expect(await pending).toBeInstanceOf(AccountDeletionConflictError)
    expect(await h.read(seed)).toMatchObject({ balance: 17, ledger: 17, grants: 17, generation: 'queued' })
    expect(await h.database.query("SELECT id FROM sessions WHERE user_id='owner'")).toHaveLength(2)
    expect(await h.database.query('SELECT * FROM deleted_accounts')).toEqual([])
  } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await pending; await h.close() }
})
it.each(['tail', 'check', 'unique'] as const)('未知 %s 故障保留原对象并全部回滚', async fault => {
  const h = await setup()
  let original: unknown
  try {
    if (fault === 'tail') {
      await h.database.execute("CREATE FUNCTION reject_session_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'session tail failure' USING ERRCODE='23514'; END $$")
      await h.database.execute('CREATE TRIGGER deletion_tail BEFORE DELETE ON sessions FOR EACH ROW EXECUTE FUNCTION reject_session_delete()')
    }
    if (fault === 'check') await h.database.execute("ALTER TABLE users ADD CONSTRAINT unknown_deletion_check CHECK(status='active')")
    if (fault === 'unique') await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('collision','deleted+owner@deleted.invalid','2026-01-01')")
    const store = createPostgresAccountDeletionStore({ async connect() {
      const client = await h.pool!.connect()
      return new Proxy(client, { get(target, key) {
        if (key !== 'query') return Reflect.get(target, key)
        return (...args: unknown[]) => Reflect.apply(target.query, target, args).catch((error: unknown) => { original = error; throw error })
      } })
    } })
    const error = await store.commit({ expected: await h.store.preflight('owner'), emailHash: 'hash', now }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error); expect(error).toBe(original)
    expect(error).toMatchObject({ code: fault === 'unique' ? '23505' : '23514' })
    expect(error).toHaveProperty('stack', expect.any(String))
    expect(await h.database.first("SELECT email,status,credits FROM users WHERE id='owner'")).toEqual({ email: 'owner@example.com', status: 'active', credits: 17 })
    for (const table of ['generations','uploads','email_outbox']) expect(await h.database.query(`SELECT user_id FROM ${table} WHERE user_id='owner'`)).toHaveLength(1)
    expect(await h.database.query("SELECT id FROM sessions WHERE user_id='owner'")).toHaveLength(2)
    expect(await h.database.query('SELECT * FROM deleted_accounts')).toEqual([])
    expect(await h.read(seed)).toMatchObject({ balance: 17, ledger: 17, grants: 17 })
  } finally { await h.close() }
})
it('注销重复邮箱哈希只忽略该主键，不重复写入', async () => {
  const h = await setup()
  try {
    await h.database.execute("INSERT INTO deleted_accounts(email_hash,deleted_at) VALUES ('hash','2026-01-01')")
    await h.store.commit({ expected: await h.store.preflight('owner'), emailHash: 'hash', now })
    expect(await h.database.query('SELECT * FROM deleted_accounts')).toEqual([{ email_hash: 'hash', deleted_at: '2026-01-01' }])
  } finally { await h.close() }
})
it('注销持有邮箱身份锁，重注册等待完整提交并识别注销哈希，不重复赠送', async () => {
  const h = await setup(), blocker = await h.pool!.connect()
  let deletion: Promise<void> | undefined, signup: ReturnType<ReturnType<typeof createPostgresSignupStore>['signup']> | undefined
  try {
    const expected = await h.store.preflight('owner')
    await blocker.query('BEGIN'); await blocker.query("SELECT id FROM users WHERE id='owner' FOR UPDATE")
    const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    const emailHash = await sha256Hex('deleted-email:secret:owner@example.com')
    deletion = h.store.commit({ expected, emailHash, now })
    await waitBlocked(h, pid)
    const deletionPid = (await h.pool!.query('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rows[0].pid
    signup = createPostgresSignupStore(h.pool!).signup({ id: 'returning', now,
      deletedEmailHash: emailHash, admin: false, signupBonusCredits: 10, signupBonusValidDays: 30,
      profile: { email: 'owner@example.com', googleSub: 'google', name: null, picture: null, country: null, locale: null } })
    await waitBlocked(h, deletionPid)
    expect(await h.database.query('SELECT * FROM deleted_accounts')).toEqual([])
    await blocker.query('COMMIT')
    await deletion
    expect(await signup).toMatchObject({ id: 'returning', credits: 0, email: 'owner@example.com' })
    expect(await h.database.query("SELECT * FROM credit_ledger WHERE reason='signup_bonus'")).toEqual([])
    expect(await h.database.query('SELECT * FROM referrals')).toEqual([])
    expect(await h.database.query('SELECT * FROM deleted_accounts')).toEqual([{ email_hash: emailHash, deleted_at: now }])
  } finally { await blocker.query('ROLLBACK'); blocker.release(); if (deletion) await deletion; if (signup) await signup; await h.close() }
})
