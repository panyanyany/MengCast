import { describe, expect, it } from 'vitest'
import { deleteAccount, type AccountDeletionDependencies } from '../../src/server/account-deletion'
import { AccountDeletionConflictError } from '../../src/server/accounts/deletion-store'
import { deletedEmailHash, upsertUser } from '../../src/server/auth'
import { createD1AccountDeletionStore } from '../../src/server/platform/database/d1-account-deletion-store'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

/** 共享业务入口使用真实原生数据库；仅对象存储是隔离系统边界。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  const signup = backend === 'd1' ? createD1SignupStore(h.d1!) : createPostgresSignupStore(h.pool!)
  const profile = { email: 'owner@example.com', name: 'Owner', picture: null, googleSub: 'google', country: null, locale: null }
  const hash = await deletedEmailHash({ SESSION_SECRET: 'same-secret' }, profile.email)
  await signup.signup({ id: 'owner', profile, now: '2026-10-27T00:00:00.000Z', admin: false,
    signupBonusCredits: 1_100_000_000, signupBonusValidDays: 0, deletedEmailHash: hash })
  await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('other','other@example.com','2026-01-01')")
  await h.database.execute("INSERT INTO sessions(id,user_id,created_at,expires_at) VALUES ('one','owner','2026-01-01','2099-01-01'),('two','owner','2026-01-01','2099-01-01'),('other','other','2026-01-01','2099-01-01')")
  const objects = new Set(['uploads/owner/a','uploads/owner/b','outputs/owner/video','uploads/other/a','outputs/other/video'])
  let afterDelete: (() => Promise<void>) | undefined
  const deps: AccountDeletionDependencies = {
    store: backend === 'd1' ? createD1AccountDeletionStore(h.d1!) : createPostgresAccountDeletionStore(h.pool!), sessionSecret: 'same-secret',
    media: {
      async list({ prefix, cursor }) {
        const keys = [...objects].filter(key => key.startsWith(prefix) && (!cursor || key > cursor)).sort()
        return { keys: keys.slice(0,1), cursor: keys.length > 1 ? keys[0] : undefined }
      },
      async deleteMany(keys) { keys.forEach(key => objects.delete(key)); if (afterDelete) { const action = afterDelete; afterDelete = undefined; await action() } },
    },
  }
  return { ...h, signup, profile, hash, deps, objects, onDelete(action: () => Promise<void>) { afterDelete = action } }
}
/** 测试资格变化使用真正订阅写入，不模拟业务 store。 */
async function subscription(h: Awaited<ReturnType<typeof setup>>, id: string, cancel: number) {
  await h.database.execute(`INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,
    credits_per_month,amount_cents,currency,status,cancel_at_period_end,created_at,updated_at)
    VALUES ('${id}','owner','mock','${id}','plan','month',10,100,'USD','active',${cancel},'${id}','2026-01-01')`)
}
for (const backend of ['d1','postgres'] as const) describe(`${backend} 注销共用入口`, () => {
  it('本人媒体分页清完，全部余额及两会话撤销；重注册不赠送或绑定邀请', async () => {
    const h = await setup(backend)
    try {
      await deleteAccount(h.deps, 'owner')
      expect([...h.objects]).toEqual(['uploads/other/a','outputs/other/video'])
      expect(await h.database.first("SELECT status,credits FROM users WHERE id='owner'")).toEqual({ status: 'deleted', credits: 0 })
      expect(await h.database.query('SELECT user_id FROM sessions')).toEqual([{ user_id: 'other' }])
      expect(await h.database.query('SELECT email_hash FROM deleted_accounts')).toEqual([{ email_hash: h.hash }])
      await h.database.execute("UPDATE users SET referral_code='INVITER2' WHERE id='other'")
      const next = await upsertUser({ store: h.signup, signupBonusCredits: 5, signupBonusValidDays: 0, adminEmails: [], sessionSecret: 'same-secret' },
        { ...h.profile, referral: { code: 'INVITER2', ipHash: 'ip' } })
      expect(next).toMatchObject({ email: 'owner@example.com', credits: 0 })
      expect(await h.database.query('SELECT * FROM referrals')).toEqual([])
      expect(await h.database.query("SELECT delta FROM credit_ledger WHERE reason='account_deleted'")).toEqual([{ delta: -1_100_000_000 }])
    } finally { await h.close() }
  })
  it.each(['list','delete'] as const)('媒体 %s 失败保留原错，数据库身份余额与会话不动', async failure => {
    const h = await setup(backend)
    try {
      const error = new Error('Object storage unavailable')
      if (failure === 'list') h.deps.media.list = async () => { throw error }
      else h.deps.media.deleteMany = async () => { throw error }
      await expect(deleteAccount(h.deps, 'owner')).rejects.toBe(error)
      expect(await h.database.first("SELECT status,credits FROM users WHERE id='owner'")).toEqual({ status: 'active', credits: 1_100_000_000 })
      expect(await h.database.query("SELECT id FROM sessions WHERE user_id='owner'")).toHaveLength(2)
    } finally { await h.close() }
  })
  it('数据库失败保留账户及会话，但已清媒体如实保持删除', async () => {
    const h = await setup(backend)
    try {
      if (backend === 'd1') await h.database.execute("CREATE TRIGGER deletion_failure BEFORE UPDATE ON users WHEN NEW.status='deleted' BEGIN SELECT RAISE(ABORT,'deletion_failure'); END")
      else await h.database.execute("ALTER TABLE users ADD CONSTRAINT deletion_failure CHECK(status!='deleted')")
      await expect(deleteAccount(h.deps, 'owner')).rejects.toThrow('deletion_failure')
      expect([...h.objects]).toEqual(['uploads/other/a','outputs/other/video'])
      expect(await h.database.first("SELECT status,credits FROM users WHERE id='owner'")).toEqual({ status: 'active', credits: 1_100_000_000 })
      expect(await h.database.query("SELECT id FROM sessions WHERE user_id='owner'")).toHaveLength(2)
      expect(await h.database.query('SELECT * FROM deleted_accounts')).toEqual([])
    } finally { await h.close() }
  })
  it('任何有效自动续费订阅先拒绝，不清媒体', async () => {
    const h = await setup(backend)
    try {
      await subscription(h, 'old', 0); await subscription(h, 'z-new', 1)
      const before = [...h.objects]
      await expect(deleteAccount(h.deps, 'owner')).rejects.toMatchObject({ code: 'subscription_active' })
      expect([...h.objects]).toEqual(before)
    } finally { await h.close() }
  })
  it.each(['subscription','identity'] as const)('媒体清理中 %s 变化，最终资格拒绝且不重放旧计划', async change => {
    const h = await setup(backend)
    try {
      h.onDelete(async () => {
        if (change === 'subscription') await subscription(h, 'new', 0)
        else await h.database.execute("UPDATE users SET email='changed@example.com' WHERE id='owner'")
      })
      const pending = deleteAccount(h.deps, 'owner')
      if (change === 'subscription') await expect(pending).rejects.toMatchObject({ code: 'subscription_active' })
      else await expect(pending).rejects.toBeInstanceOf(AccountDeletionConflictError)
      expect([...h.objects]).toEqual(['uploads/other/a','outputs/other/video'])
      expect(await h.database.first("SELECT status,credits FROM users WHERE id='owner'")).toEqual({ status: 'active', credits: 1_100_000_000 })
      expect(await h.database.query("SELECT id FROM sessions WHERE user_id='owner'")).toHaveLength(2)
      expect(await h.database.query('SELECT * FROM deleted_accounts')).toEqual([])
    } finally { await h.close() }
  })
})
