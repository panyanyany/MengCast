import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { requestAttribution } from '../../src/server/attribution'
import { upsertUser } from '../../src/server/auth'
import { ensureReferralCode, requestReferral, referralIpHash } from '../../src/server/referrals'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import { createD1ReferralQueryStore, createPostgresReferralQueryStore } from '../../src/server/platform/database/referral-query-store'
import type { AppContext } from '../../src/server/types'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const secret = 'isolated-referral-metadata-secret'
/** HTTP只提取元数据；真实注册、赠送及邀请绑定统一交给已有原生store。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  try {
    const native = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
    const errors: unknown[] = []
    const store = { signup: async (...args: Parameters<typeof native.signup>) => {
      try { return await native.signup(...args) }
      catch (error) { errors.push(error); throw error }
    } }
    const signup = { store, signupBonusCredits: 7, signupBonusValidDays: 2, adminEmails: [], sessionSecret: secret }
    const inviter = await upsertUser(signup, { email: 'inviter@example.com', name: '邀请人', picture: null,
      googleSub: null, country: null, locale: null })
    // 邀请码经既有原生认领能力生成，不伪造邀请绑定SQL。
    const code = await ensureReferralCode(h.d1 ? createD1ReferralQueryStore(h.d1) : createPostgresReferralQueryStore(h.pool!), inviter.id)
    let caught: unknown
    const host = new Hono<AppContext>()
    host.onError((error, c) => { caught = error; return c.json({ error: 'internal_error' }, 500) })
    host.post('/signup', async c => {
      const mode = c.req.query('mode') ?? 'null'
      const country = mode === 'trusted' ? 'NZ' : mode === 'worker' ? c.req.header('cf-ipcountry') ?? null : null
      const clientIp = mode === 'trusted' ? '2001:db8:1:2::1' : mode === 'worker' ? c.req.header('cf-connecting-ip') ?? null : null
      const attribution = mode === 'legacy' ? requestAttribution(c, 'first') : requestAttribution(c, 'first', { country })
      const referral = await requestReferral(c, { active: mode !== 'paused', sessionSecret: secret, clientIp })
      const user = await upsertUser(signup, { email: `${mode}@example.com`, name: '受邀人', picture: null,
        googleSub: null, country: null, locale: null, attribution, referral })
      return c.json({ id: user.id })
    })
    const request = (mode: string, cookie = `vt_ref=${code}`) => host.request(`https://localhost/signup?mode=${mode}`, {
      method: 'POST', headers: { cookie, 'cf-ipcountry': 'US', 'cf-connecting-ip': '198.51.100.4' },
    })
    return { ...h, inviter, errors, request, caught: () => caught }
  } catch (error) { await h.close(); throw error }
}

for (const backend of ['d1', 'postgres'] as const) describe(`${backend}登录请求显式元数据`, () => {
  it.each(['null', 'trusted', 'worker', 'legacy'])('%s真实持久化国家和邀请IP，不从伪CF头补显式空值', async mode => {
    const f = await setup(backend)
    try {
      const res = await f.request(mode)
      expect(res.status).toBe(200)
      expect(res.headers.get('set-cookie')).toContain('vt_ref=;')
      const users = await f.database.query<{ id: string; country: string | null; credits: number }>(
        `SELECT id,country,credits FROM users WHERE email='${mode}@example.com'`)
      expect(users).toHaveLength(1)
      const user = users[0]!
      expect(user.country).toBe(mode === 'null' ? null : mode === 'trusted' ? 'NZ' : 'US')
      expect(user.credits).toBe(7)
      const refs = await f.database.query('SELECT invitee_id,inviter_id,ip_hash,status,reject_reason FROM referrals')
      expect(refs).toEqual([{ invitee_id: user.id, inviter_id: f.inviter.id, ip_hash: await referralIpHash(secret,
        mode === 'trusted' ? '2001:db8:1:2::1' : mode === 'worker' ? '198.51.100.4' : null), status: 'pending', reject_reason: null }])
      expect(await f.database.query("SELECT delta,reason FROM credit_ledger WHERE reason='signup_bonus' ORDER BY user_id"))
        .toEqual([{ delta: 7, reason: 'signup_bonus' }, { delta: 7, reason: 'signup_bonus' }])
    } finally { await f.close() }
  })
  it('暂停或无效邀请码保持旧清cookie及不绑定规则，注册赠送仍真实执行', async () => {
    const f = await setup(backend)
    try {
      const paused = await f.request('paused')
      expect(paused.status).toBe(200); expect(paused.headers.get('set-cookie')).toContain('vt_ref=;')
      const invalid = await f.request('invalid', 'vt_ref=invalid')
      expect(invalid.status).toBe(200); expect(invalid.headers.get('set-cookie')).toBeNull()
      expect(await f.database.query('SELECT * FROM referrals')).toEqual([])
      expect(await f.database.query('SELECT * FROM users')).toHaveLength(3)
    } finally { await f.close() }
  })
  it('真实注册INSERT故障不吞原数据库Error或留下部分赠送与邀请', async () => {
    const f = await setup(backend)
    try {
      await f.database.execute('CREATE TABLE metadata_guard(ok INTEGER CONSTRAINT metadata_signup_check CHECK(ok=1))')
      if (f.d1) await f.database.execute('CREATE TRIGGER metadata_guard AFTER INSERT ON users BEGIN INSERT INTO metadata_guard VALUES(0); END')
      else {
        await f.database.execute('CREATE FUNCTION metadata_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO metadata_guard VALUES(0); RETURN NEW; END $$')
        await f.database.execute('CREATE TRIGGER metadata_guard AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION metadata_guard()')
      }
      const before = await Promise.all(['users', 'credit_grants', 'credit_ledger', 'referrals'].map(table => f.database.query(`SELECT * FROM ${table} ORDER BY 1`)))
      const res = await f.request('null')
      expect(res.status).toBe(500); expect(f.errors).toHaveLength(1)
      expect(f.caught()).toBe(f.errors[0])
      const error = f.caught()
      expect(error).toBeInstanceOf(Error)
      expect(error instanceof Error ? error.message : '').toContain('metadata_signup_check')
      expect(error instanceof Error ? error.stack : undefined).toBeTruthy()
      expect(await Promise.all(['users', 'credit_grants', 'credit_ledger', 'referrals'].map(table => f.database.query(`SELECT * FROM ${table} ORDER BY 1`)))).toEqual(before)
    } finally { await f.close() }
  })
})
