import { expect, it } from 'vitest'
import type { SignupCommand } from '../../src/server/accounts/signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import { lockAccountIdentities } from '../../src/server/platform/database/account-identity-locks'
import { createPostgresDatabase } from '../../src/server/platform/database/postgres'
import { createBusinessHarness } from './business-harness'

const command = (id = 'new'): SignupCommand => ({ id, now: '2026-10-27T00:00:00.000Z', admin: false,
  signupBonusCredits: 10, signupBonusValidDays: 30, deletedEmailHash: 'deleted-hash',
  profile: { email: 'new@example.com', name: 'New', picture: null, googleSub: 'google', country: null, locale: 'zh' },
})
/** 每例使用独立 schema，结果从真实账务与身份数据读取。 */
async function setup() {
  const h = await createBusinessHarness('postgres')
  return { ...h, store: createPostgresSignupStore(h.pool!) }
}
it('原生注册同时提交身份、赠送和批次', async () => {
  const h = await setup()
  try {
    expect(await h.store.signup(command())).toMatchObject({ id: 'new', email: 'new@example.com', credits: 10 })
    expect(await h.database.query('SELECT delta,idempotency_key FROM credit_ledger')).toEqual([{ delta: 10, idempotency_key: 'signup:new' }])
    expect(await h.database.query('SELECT remaining,expires_at FROM credit_grants')).toEqual([{ remaining: 10, expires_at: '2026-11-26T00:00:00.000Z' }])
  } finally { await h.close() }
})
it.each(['email', 'sub', 'conflicting-sub', 'dev-bind'] as const)('并发 %s 仅一身份及一份赠送', async mode => {
  const h = await setup()
  try {
    const a = command('a'), b = command('b')
    if (mode === 'email') { a.profile.googleSub = null; b.profile.googleSub = null }
    if (mode === 'sub') b.profile.email = 'changed@example.com'
    if (mode === 'conflicting-sub' || mode === 'dev-bind') b.profile.googleSub = 'other'
    if (mode === 'dev-bind') { const dev = command(); dev.profile.googleSub = null; await h.store.signup(dev) }
    const results = await Promise.allSettled([h.store.signup(a), h.store.signup(b)])
    const success = results.filter(r => r.status === 'fulfilled')
    expect(success).toHaveLength(mode === 'email' || mode === 'sub' ? 2 : 1)
    if (success.length === 2) expect(success[0]).toEqual(success[1])
    else expect(results.find(r => r.status === 'rejected')).toMatchObject({ reason: { code: 'account_conflict' } })
    expect(await h.database.query('SELECT credits FROM users')).toEqual([{ credits: 10 }])
    expect(await h.database.query('SELECT delta FROM credit_ledger')).toEqual([{ delta: 10 }])
    expect(await h.database.query('SELECT remaining FROM credit_grants')).toEqual([{ remaining: 10 }])
  } finally { await h.close() }
})
it('sub 优先、实际邮箱扩锁，管理员不降级且 null 保留资料', async () => {
  const h = await setup()
  try {
    const first = command(); first.admin = true
    await h.store.signup(first)
    const other = command('other'); other.profile.email = 'other@example.com'; other.profile.googleSub = 'other'
    await h.store.signup(other)
    const c = command('unused'); c.profile.email = 'other@example.com'; c.profile.name = null
    expect(await h.store.signup(c)).toMatchObject({ id: 'new', email: 'new@example.com', role: 'admin', name: 'New', credits: 10 })
    c.profile.name = ''; c.profile.picture = ''
    expect(await h.store.signup(c)).toMatchObject({ name: '', avatar_url: '' })
  } finally { await h.close() }
})
/** 等待真实锁阻塞，避免靠固定延迟假定业务已完成预读。 */
async function waitBlocked(h: Awaited<ReturnType<typeof setup>>, pid: number) {
  for (let i = 0; i < 200; i++) {
    if ((await h.pool!.query('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Signup did not wait on the expected database lock')
}
it.each(['banned', 'deleted-hash'] as const)('锁等待后重读 %s，拒绝过期资格', async mode => {
  const h = await setup(), blocker = await h.pool!.connect()
  let pending: Promise<unknown> | undefined
  try {
    if (mode === 'banned') await h.store.signup(command())
    await blocker.query('BEGIN')
    if (mode === 'banned') await blocker.query("SELECT id FROM users WHERE id='new' FOR UPDATE")
    else await lockAccountIdentities(createPostgresDatabase(blocker), ['email:new@example.com'])
    const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    pending = h.store.signup(command()).then(value => ({ value }), error => ({ error }))
    await waitBlocked(h, pid)
    if (mode === 'banned') await blocker.query("UPDATE users SET status='banned' WHERE id='new'")
    else await blocker.query("INSERT INTO deleted_accounts(email_hash,deleted_at) VALUES ('deleted-hash','2026-10-27')")
    await blocker.query('COMMIT')
    if (mode === 'banned') expect(await pending).toMatchObject({ error: { code: 'account_disabled' } })
    else {
      expect(await pending).toMatchObject({ value: { credits: 0 } })
      expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
    }
  } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await pending; await h.close() }
})
it.each(['gift', 'referral', 'unique'] as const)('未知 %s 故障保留原始约束，全部身份权益回滚', async fault => {
  const h = await setup()
  try {
    await h.database.execute("INSERT INTO users(id,email,referral_code,created_at) VALUES ('inviter','inviter@example.com','INVITER2','2026-01-01')")
    const c = command(); c.profile.referral = { code: 'INVITER2', ipHash: 'ip' }
    if (fault === 'unique') await h.database.execute('CREATE UNIQUE INDEX unexpected_email_name ON users(name)')
    if (fault === 'unique') await h.database.execute("UPDATE users SET name='New' WHERE id='inviter'")
    else await h.database.execute(`ALTER TABLE ${fault === 'gift' ? 'credit_grants' : 'referrals'} ADD CONSTRAINT unexpected_signup_failure CHECK (false)`)
    await expect(h.store.signup(c)).rejects.toMatchObject({ code: fault === 'unique' ? '23505' : '23514', constraint: fault === 'unique' ? 'unexpected_email_name' : 'unexpected_signup_failure' })
    expect(await h.database.query("SELECT id FROM users WHERE id='new'")).toEqual([])
    expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
    expect(await h.database.query('SELECT * FROM credit_grants')).toEqual([])
    expect(await h.database.query('SELECT * FROM referrals')).toEqual([])
  } finally { await h.close() }
})
it('邀请 IP 配额串行判定；超过上限明确拒绝，奖励未重复', async () => {
  const h = await setup()
  try {
    await h.database.execute("INSERT INTO users(id,email,referral_code,created_at) VALUES ('inviter','inviter@example.com','INVITER2','2026-01-01')")
    const users = await Promise.all(Array.from({ length: 5 }, (_, i) => {
      const c = command(`new${i}`); c.profile.email = `new${i}@example.com`; c.profile.googleSub = `sub${i}`
      c.profile.referral = { code: 'INVITER2', ipHash: 'ip' }; return h.store.signup(c)
    }))
    expect(users.map(u => u.credits)).toEqual([10,10,10,10,10])
    expect(await h.database.query("SELECT status,COUNT(*)::int AS n FROM referrals GROUP BY status ORDER BY status")).toEqual([{ status: 'pending', n: 3 }, { status: 'rejected', n: 2 }])
  } finally { await h.close() }
})
it.each(['inactive', 'changed-code'] as const)('邀请人锁等待后 %s，资格重读不使用未锁定邀请人', async mode => {
  const h = await setup(), blocker = await h.pool!.connect()
  let pending: Promise<unknown> | undefined
  try {
    await h.database.execute("INSERT INTO users(id,email,referral_code,created_at) VALUES ('a_inviter','a@example.com','INVITER2','2026-01-01'),('b_inviter','b@example.com',NULL,'2026-01-01')")
    await blocker.query('BEGIN')
    await blocker.query("SELECT id FROM users WHERE id='a_inviter' FOR UPDATE")
    const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    const c = command(); c.profile.referral = { code: 'INVITER2', ipHash: 'ip' }
    pending = h.store.signup(c)
    await waitBlocked(h, pid)
    if (mode === 'inactive') await blocker.query("UPDATE users SET status='banned' WHERE id='a_inviter'")
    else {
      await blocker.query("UPDATE users SET referral_code=NULL WHERE id='a_inviter'")
      await blocker.query("UPDATE users SET referral_code='INVITER2' WHERE id='b_inviter'")
    }
    await blocker.query('COMMIT')
    expect(await pending).toMatchObject({ id: 'new', credits: 10 })
    expect(await h.database.query('SELECT inviter_id,status FROM referrals')).toEqual(mode === 'inactive' ? [] : [{ inviter_id: 'b_inviter', status: 'pending' }])
    expect(await h.database.query('SELECT delta FROM credit_ledger')).toEqual([{ delta: 10 }])
  } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await pending; await h.close() }
})
it('sub 命中实际邮箱后整事务扩锁，与该邮箱注销身份锁协调', async () => {
  const h = await setup(), blocker = await h.pool!.connect()
  let pending: Promise<unknown> | undefined
  try {
    await h.store.signup(command())
    await blocker.query('BEGIN')
    await lockAccountIdentities(createPostgresDatabase(blocker), ['email:new@example.com'])
    const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    const c = command('ignored'); c.profile.email = 'changed@example.com'
    pending = h.store.signup(c).then(value => ({ value }), error => ({ error }))
    await waitBlocked(h, pid)
    await blocker.query("UPDATE users SET status='banned' WHERE id='new'")
    await blocker.query('COMMIT')
    expect(await pending).toMatchObject({ error: { code: 'account_disabled' } })
  } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await pending; await h.close() }
})
it.each(['sub', 'email'] as const)('账户锁等待期间 %s 转移后重开，不能更新未锁新归属', async mode => {
  const h = await setup(), blocker = await h.pool!.connect()
  let pending: Promise<unknown> | undefined
  try {
    const c = command(); if (mode === 'email') c.profile.googleSub = null
    await h.store.signup(c)
    await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('other','other@example.com','2026-01-01')")
    await blocker.query('BEGIN')
    await blocker.query("SELECT id FROM users WHERE id='new' FOR UPDATE")
    const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    c.id = 'unused'; c.profile.name = 'Updated'
    pending = h.store.signup(c)
    await waitBlocked(h, pid)
    if (mode === 'sub') {
      await blocker.query("UPDATE users SET google_sub=NULL WHERE id='new'")
      await blocker.query("UPDATE users SET google_sub='google' WHERE id='other'")
    } else {
      await blocker.query("UPDATE users SET email='moved@example.com' WHERE id='new'")
      await blocker.query("UPDATE users SET email='new@example.com' WHERE id='other'")
    }
    await blocker.query('COMMIT')
    expect(await pending).toMatchObject({ id: 'other', name: 'Updated', credits: 0 })
    expect(await h.database.first("SELECT name FROM users WHERE id='new'")).toEqual({ name: 'New' })
    expect(await h.database.query('SELECT delta FROM credit_ledger')).toEqual([{ delta: 10 }])
  } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await pending; await h.close() }
})
