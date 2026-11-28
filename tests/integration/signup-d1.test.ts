import { expect, it } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import type { SignupCommand } from '../../src/server/accounts/signup-store'

const command = (id = 'new'): SignupCommand => ({ id, now: '2026-10-27T00:00:00.000Z', admin: false,
  signupBonusCredits: 10, signupBonusValidDays: 30, deletedEmailHash: 'deleted-hash',
  profile: { email: 'new@example.com', name: 'New', picture: null, googleSub: 'google', country: null, locale: 'zh' },
})
/** 独立真实 D1 数据库提供注册、赠送及邀请的共同提交证据。 */
async function setup() {
  const h = await createBusinessHarness('d1')
  return { ...h, store: createD1SignupStore(h.d1!) }
}
it('账户与赠送在同批创建，邮箱规范化且有效期来自命令', async () => {
  const h = await setup()
  try {
    const c = command(); c.profile.email = ' NEW@example.com '
    expect(await h.store.signup(c)).toMatchObject({ id: 'new', email: 'new@example.com', credits: 10, google_sub: 'google' })
    expect(await h.database.query('SELECT delta,idempotency_key FROM credit_ledger')).toEqual([{ delta: 10, idempotency_key: 'signup:new' }])
    expect(await h.database.query('SELECT expires_at,remaining FROM credit_grants')).toEqual([{ expires_at: '2026-11-26T00:00:00.000Z', remaining: 10 }])
  } finally { await h.close() }
})

it.each(['email', 'sub'] as const)('并发相同 %s 只创建一账户与一份赠送', async mode => {
  const h = await setup()
  try {
    const a = command('a'), b = command('b')
    if (mode === 'email') { a.profile.googleSub = null; b.profile.googleSub = null }
    else b.profile.email = 'changed@example.com'
    const users = await Promise.all([h.store.signup(a), h.store.signup(b)])
    expect(users[0].id).toBe(users[1].id)
    expect(await h.database.query('SELECT credits FROM users')).toEqual([{ credits: 10 }])
    expect(await h.database.query('SELECT delta FROM credit_ledger')).toEqual([{ delta: 10 }])
    expect(await h.database.query('SELECT remaining FROM credit_grants')).toEqual([{ remaining: 10 }])
  } finally { await h.close() }
})
it('dev 邮箱并发绑定两个 sub，仅一个成功且不改邮箱', async () => {
  const h = await setup()
  try {
    const dev = command(); dev.profile.googleSub = null
    await h.store.signup(dev)
    const a = command('a'), b = command('b'); b.profile.googleSub = 'other-sub'
    const results = await Promise.allSettled([h.store.signup(a), h.store.signup(b)])
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.find(r => r.status === 'rejected')).toMatchObject({ reason: { code: 'account_conflict' } })
    expect(await h.database.query('SELECT email,google_sub,credits FROM users')).toEqual([{ email: 'new@example.com', google_sub: 'google', credits: 10 }])
  } finally { await h.close() }
})
it('sub 优先于冲突邮箱，资料更新保留原邮箱和余额', async () => {
  const h = await setup()
  try {
    await h.store.signup(command())
    const other = command('other'); other.profile.email = 'other@example.com'; other.profile.googleSub = 'other'
    await h.store.signup(other)
    const c = command('ignored'); c.profile.email = 'other@example.com'; c.profile.name = null; c.admin = true
    expect(await h.store.signup(c)).toMatchObject({ id: 'new', email: 'new@example.com', name: 'New', role: 'admin', credits: 10 })
  } finally { await h.close() }
})
it('注销哈希在预读后出现，重规划后不赠送或绑定邀请', async () => {
  const h = await setup()
  try {
    await h.database.execute("INSERT INTO users(id,email,referral_code,created_at) VALUES ('inviter','inviter@example.com','INVITER2','2026-01-01')")
    const batch = h.d1!.batch.bind(h.d1!)
    let first = true
    h.d1!.batch = async statements => {
      if (first) { first = false; await h.database.execute("INSERT INTO deleted_accounts(email_hash,deleted_at) VALUES ('deleted-hash','2026-10-01')") }
      return batch(statements)
    }
    const c = command(); c.profile.referral = { code: 'INVITER2', ipHash: 'ip' }
    expect(await h.store.signup(c)).toMatchObject({ credits: 0 })
    expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
    expect(await h.database.query('SELECT * FROM referrals')).toEqual([])
  } finally { await h.close() }
})
it.each(['banned', 'sub', 'name', 'role'] as const)('已有账户批前 %s 变化必须重新核验', async field => {
  const h = await setup()
  try {
    const c = command(); c.profile.googleSub = null
    await h.store.signup(c)
    const batch = h.d1!.batch.bind(h.d1!)
    let first = true
    h.d1!.batch = async statements => {
      if (first) {
        first = false
        const patch = { banned: "status='banned'", sub: "google_sub='competing'", name: "name='Latest'", role: "role='admin'" }[field]
        await h.database.execute(`UPDATE users SET ${patch} WHERE id='new'`)
      }
      return batch(statements)
    }
    const next = command('ignored'); next.profile.name = null
    const result = h.store.signup(next)
    if (field === 'banned' || field === 'sub') await expect(result).rejects.toMatchObject({ code: field === 'banned' ? 'account_disabled' : 'account_conflict' })
    else expect(await result).toMatchObject(field === 'name' ? { name: 'Latest' } : { role: 'admin' })
    expect(await h.database.query('SELECT delta FROM credit_ledger')).toEqual([{ delta: 10 }])
  } finally { await h.close() }
})
it('邀请同 IP 到上限仍保留 rejected ip_limit 语义', async () => {
  const h = await setup()
  try {
    const { site } = await import('../../src/config/site')
    await h.database.execute("INSERT INTO users(id,email,referral_code,created_at) VALUES ('inviter','inviter@example.com','INVITER2','2026-01-01')")
    for (let i = 0; i <= site.referralMaxPerIp; i++) {
      const c = command(`user${i}`); c.profile.email = `user${i}@example.com`; c.profile.googleSub = `sub${i}`; c.profile.referral = { code: 'INVITER2', ipHash: 'same-ip' }
      await h.store.signup(c)
    }
    expect(await h.database.query('SELECT status,reject_reason FROM referrals ORDER BY invitee_id DESC LIMIT 1')).toEqual([{ status: 'rejected', reject_reason: 'ip_limit' }])
  } finally { await h.close() }
})
it.each(['gift', 'referral', 'primary', 'otherUnique'] as const)('未知 %s 故障保持原错且无半注册', async fault => {
  const h = await setup()
  try {
    await h.database.execute("INSERT INTO users(id,email,referral_code,created_at) VALUES ('inviter','inviter@example.com','INVITER2','2026-01-01')")
    if (fault === 'gift' || fault === 'referral') await h.database.execute(`CREATE TRIGGER signup_failure BEFORE INSERT ON ${fault === 'gift' ? 'credit_grants' : 'referrals'} BEGIN SELECT RAISE(ABORT,'CHECK constraint failed: signup_failure'); END`)
    if (fault === 'otherUnique') {
      await h.database.execute("UPDATE users SET name='New' WHERE id='inviter'")
      await h.database.execute('CREATE UNIQUE INDEX signup_unknown_unique ON users(name)')
    }
    const c = command(fault === 'primary' ? 'inviter' : 'new'); c.profile.referral = { code: 'INVITER2', ipHash: 'ip' }
    let original: unknown, batches = 0
    const batch = h.d1!.batch.bind(h.d1!)
    h.d1!.batch = async statements => { batches++; try { return await batch(statements) } catch (error) { original = error; throw error } }
    const error = await h.store.signup(c).then(() => null, (e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect(error).toBe(original)
    expect((error as Error).stack).toBeTruthy()
    expect(batches).toBe(1)
    expect(await h.database.query('SELECT id FROM users')).toEqual([{ id: 'inviter' }])
    expect(await h.database.query('SELECT * FROM referrals')).toEqual([])
    expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
    expect(await h.database.query('SELECT * FROM credit_grants')).toEqual([])
    expect(await h.database.query('SELECT * FROM account_guard')).toEqual([])
  } finally { await h.close() }
})
it('新邮箱并发不同非空 sub，只允许一个身份注册和赠送', async () => {
  const h = await setup()
  try {
    const a = command('a'), b = command('b'); b.profile.googleSub = 'other-google'
    const results = await Promise.allSettled([h.store.signup(a), h.store.signup(b)])
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.find(r => r.status === 'rejected')).toMatchObject({ reason: { code: 'account_conflict' } })
    expect(await h.database.query('SELECT email,google_sub,credits FROM users')).toEqual([{ email: 'new@example.com', google_sub: 'google', credits: 10 }])
    expect(await h.database.query('SELECT delta FROM credit_ledger')).toEqual([{ delta: 10 }])
    expect(await h.database.query('SELECT remaining FROM credit_grants')).toEqual([{ remaining: 10 }])
  } finally { await h.close() }
})
