import { upsertUser as upsertWorkersUser } from '../../src/server/platform/workers-auth'
import { expect, it } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { upsertUser } from '../../src/server/auth'

const profile = { email: 'new@example.com', name: 'New', picture: null, googleSub: 'google', country: null, locale: 'zh' }
it('Env 真实并发注册同邮箱都成功且只赠一次', async () => {
  const h = await createBusinessHarness('d1')
  try {
    // 设置表为权威来源，不能向已废弃的无版本缓存写配置。
    await h.database.execute("INSERT INTO settings(key,value,updated_at) VALUES ('signupBonusCredits','10','2026-10-01')")
    const env = { DB: h.d1!, KV: h.kv, SESSION_SECRET: 'signup-secret', ADMIN_EMAILS: '' } as unknown as Env
    const results = await Promise.allSettled([upsertWorkersUser(env, profile), upsertWorkersUser(env, profile)])
    expect(results.every(r => r.status === 'fulfilled')).toBe(true)
    expect(await h.database.query('SELECT email,credits FROM users')).toEqual([{ email: 'new@example.com', credits: 10 }])
    expect(await h.database.query('SELECT delta FROM credit_ledger')).toEqual([{ delta: 10 }])
  } finally { await h.close() }
})

import { describe } from 'vitest'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import { deletedEmailHash, type SignupDependencies } from '../../src/server/auth'
import type { BusinessBackend } from './business-harness'

/** 两端公开入口只装配各自原生能力，不把 PostgreSQL 伪装成 Env。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  const deps: SignupDependencies = {
    store: backend === 'd1' ? createD1SignupStore(h.d1!) : createPostgresSignupStore(h.pool!),
    signupBonusCredits: 7, signupBonusValidDays: 2, adminEmails: [' ADMIN@example.com '], sessionSecret: 'same-secret',
  }
  return { ...h, deps }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} 原生 upsertUser 入口`, () => {
  it('重复和并发身份只赠一次，管理员按邮箱匹配，sub 更换邮箱保持原账号', async () => {
    const h = await setup(backend)
    try {
      const p = { ...profile, email: ' ADMIN@example.com ' }
      const results = await Promise.all([upsertUser(h.deps, p), upsertUser(h.deps, p)])
      expect(results[0].id).toBe(results[1].id)
      expect(results[0]).toMatchObject({ email: 'admin@example.com', credits: 7, role: 'admin' })
      expect(await upsertUser(h.deps, { ...profile, email: 'changed@example.com', name: null })).toMatchObject({ id: results[0].id, email: 'admin@example.com', name: 'New', role: 'admin', credits: 7 })
      expect(await h.database.query('SELECT idempotency_key FROM credit_ledger')).toEqual([{ idempotency_key: `signup:${results[0].id}` }])
      const grants = await h.database.query<{ expires_at: string; created_at: string }>('SELECT expires_at,created_at FROM credit_grants')
      expect(Date.parse(grants[0].expires_at) - Date.parse(grants[0].created_at)).toBeCloseTo(2 * 86400_000, -4)
    } finally { await h.close() }
  })
  it('dev 账号首次绑定 sub，冲突身份及封禁拒绝且不重复赠送', async () => {
    const h = await setup(backend)
    try {
      const first = await upsertUser(h.deps, { ...profile, googleSub: null })
      expect((await upsertUser(h.deps, profile)).id).toBe(first.id)
      await expect(upsertUser(h.deps, { ...profile, googleSub: 'other' })).rejects.toMatchObject({ code: 'account_conflict' })
      await h.database.execute("UPDATE users SET status='banned'")
      await expect(upsertUser(h.deps, profile)).rejects.toMatchObject({ code: 'account_disabled' })
      expect(await h.database.query('SELECT delta FROM credit_ledger')).toEqual([{ delta: 7 }])
    } finally { await h.close() }
  })
  it('注销邮箱哈希与 Env 相同，重登不赠送也不绑定邀请', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute("INSERT INTO users(id,email,referral_code,created_at) VALUES ('inviter','inviter@example.com','INVITER2','2026-01-01')")
      const hash = await deletedEmailHash({ SESSION_SECRET: 'same-secret' } as Env, ' NEW@example.com ')
      await h.database.execute(`INSERT INTO deleted_accounts(email_hash,deleted_at) VALUES (${backend === 'd1' ? '?' : '$1'},'2026-10-01')`, [hash])
      expect(await upsertUser(h.deps, { ...profile, referral: { code: 'INVITER2', ipHash: 'ip' } })).toMatchObject({ credits: 0 })
      expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
      expect(await h.database.query('SELECT * FROM referrals')).toEqual([])
    } finally { await h.close() }
  })
  it.each(['gift', 'referral'] as const)('未知 %s 故障不留半注册', async fault => {
    const h = await setup(backend)
    try {
      await h.database.execute("INSERT INTO users(id,email,referral_code,created_at) VALUES ('inviter','inviter@example.com','INVITER2','2026-01-01')")
      const table = fault === 'gift' ? 'credit_grants' : 'referrals'
      if (backend === 'd1') await h.database.execute(`CREATE TRIGGER signup_contract_failure BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'CHECK constraint failed: signup_contract_failure'); END`)
      else await h.database.execute(`ALTER TABLE ${table} ADD CONSTRAINT signup_contract_failure CHECK (${fault === 'gift' ? 'amount=0' : "status='rejected'"})`)
      await expect(upsertUser(h.deps, { ...profile, referral: { code: 'INVITER2', ipHash: null } })).rejects.toThrow('signup_contract_failure')
      expect(await h.database.query('SELECT id FROM users')).toEqual([{ id: 'inviter' }])
      expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
      expect(await h.database.query('SELECT * FROM credit_grants')).toEqual([])
      expect(await h.database.query('SELECT * FROM referrals')).toEqual([])
    } finally { await h.close() }
  })
})
it('Env 已有用户登录读取配置失败保留原错，任何用户资料均不写', async () => {
  const h = await createBusinessHarness('d1')
  try {
    // 设置表为权威来源，不能向已废弃的无版本缓存写配置。
    await h.database.execute("INSERT INTO settings(key,value,updated_at) VALUES ('signupBonusCredits','3','2026-10-01')")
    const env = { DB: h.d1!, KV: h.kv, SESSION_SECRET: 'secret', ADMIN_EMAILS: '' } as unknown as Env
    await upsertWorkersUser(env, profile)
    const before = await h.database.query('SELECT * FROM users')
    const error = new Error('Settings connection failed')
    h.kv.get = async () => { throw error }
    await expect(upsertWorkersUser(env, { ...profile, name: 'Should not write' })).rejects.toBe(error)
    expect(await h.database.query('SELECT * FROM users')).toEqual(before)
    expect(await h.database.query('SELECT delta FROM credit_ledger')).toEqual([{ delta: 3 }])
  } finally { await h.close() }
})
