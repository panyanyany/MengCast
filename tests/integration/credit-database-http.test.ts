import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { describe, expect, it } from 'vitest'
import { readSessionUser } from '../../src/server/accounts/session-request'
import { ledgerStatements } from '../../src/server/credits'
import { createCreditRoutes, type CreditRouteDependencies } from '../../src/server/routes/credits'

import { createD1BillingQueryStore, createPostgresBillingQueryStore } from '../../src/server/platform/database/billing-query-store'
import { createD1ReferralQueryStore, createPostgresReferralQueryStore } from '../../src/server/platform/database/referral-query-store'
import { createD1RedeemStore } from '../../src/server/platform/database/d1-redeem-store'
import { createPostgresRedeemStore } from '../../src/server/platform/database/postgres-redeem-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { DEFAULT_SETTINGS } from '../../src/server/settings'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const ORIGIN = 'http://localhost'
type LedgerResponse = { balance: number; entries: { id: string }[] }
/** 真实会话和数据库，只有当前配置、限流及Captcha边界使用明确fixture。 */
async function setup(backend: BusinessBackend, websiteUrl = ORIGIN) {
  const h = await createBusinessHarness(backend)
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  for (const user of ['owner', 'other']) {
    await h.seed({ userId: user, orderId: `${user}-order`, generationId: `${user}-generation` })
    await sessions.create({ id: await sha256Hex(user), userId: user, createdAt: '2026-01-01',
      expiresAt: '2099-01-01', userAgent: null, ip: null })
  }
  await h.database.execute(`INSERT INTO redeem_codes(code,batch_id,credits,max_uses,note,created_by,created_at)
    VALUES ('CODE2026','batch',10,5,'test','owner','2026-01-01')`)
  const settings = { ...DEFAULT_SETTINGS, referralRewardCredits: 5 }
  const calls: string[] = [], captchaIps: Array<string | undefined> = []
  const metadata = new WeakMap<Request, { clientIp: string | null }>()
  let metadataReads = 0
  let denyLimit = false
  let denyCaptcha = false
  const deps: CreditRouteDependencies = {
    trustedMetadata(request) { metadataReads++; return metadata.get(request) ?? { clientIp: null } },
    billing: h.d1 ? createD1BillingQueryStore(h.d1) : createPostgresBillingQueryStore(h.pool!),
    referral: h.d1 ? createD1ReferralQueryStore(h.d1) : createPostgresReferralQueryStore(h.pool!),
    redeem: h.d1 ? createD1RedeemStore(h.d1) : createPostgresRedeemStore(h.pool!),
    loadSettings: async () => settings, secureCookie: true, websiteUrl,
    async limit(key) { calls.push(key); if (denyLimit) throw new ApiError(429, 'rate_limited') },
    async verifyTurnstile(token, ip) { captchaIps.push(ip); calls.push(`captcha:${token}`); if (denyCaptcha) throw new ApiError(400, 'turnstile_failed') },
  }
  const host = new Hono<AppContext>()
  host.onError((error, c) => c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
    (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode))
  host.use('*', async (c, next) => {
    c.set('authentication', { sessions, signup, adminEmails: [], readLoginSettings: async () => settings })
    if (!['GET', 'HEAD'].includes(c.req.method) && c.req.header('origin') !== ORIGIN) throw new ApiError(403, 'bad_origin')
    c.set('user', await readSessionUser(c.req.raw, { sessions, cookieName: 'sid' }))
    // 注入会话已解析，原生业务后续不得依赖Cloudflare环境。
    Object.defineProperty(c, 'env', { get() { throw new Error('native credits must not read Env') } })
    await next()
  })
  host.route('/', createCreditRoutes<AppContext>(deps))
  const request = (path: string, user = 'owner', body?: unknown, origin = ORIGIN, trustedIp: string | null = '192.0.2.1', forgedIp = '192.0.2.1') => {
    const request = new Request(ORIGIN + path, { method: body === undefined ? 'GET' : 'POST', headers: { origin, cookie: user ? `sid=${user}` : '', 'content-type': 'application/json', 'cf-connecting-ip': forgedIp }, body: body === undefined ? undefined : JSON.stringify(body) })
    metadata.set(request, { clientIp: trustedIp })
    return host.request(request)
  }
  return { ...h, captchaIps, metadataReads: () => metadataReads, deps, settings, calls, request, denyLimit: () => { denyLimit = true }, denyCaptcha: () => { denyCaptcha = true } }
}
/** 查询种子通过现有原生账务能力产生，保持余额、批次与流水一致。 */
async function grant(h: Awaited<ReturnType<typeof setup>>, key: string, expiresAt: string | null, userId = 'owner') {
  const entry = { userId, delta: 2, reason: 'purchase' as const, idempotencyKey: key, expiresAt }
  if (h.d1) await h.d1.batch(ledgerStatements(h.d1, entry))
  else await postPostgresLedger(h.pool!, entry)
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} 积分HTTP`, () => {
  it('同一router可信IP逐请求变化，伪CF头与缺失不污染验证码及真实兑换三账', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute("INSERT INTO redeem_codes(code,batch_id,credits,max_uses,note,created_by,created_at) VALUES ('CODE2027','batch',10,5,'test','owner','2026'),('CODE2028','batch',10,5,'test','owner','2026')")
      for (const [i, ip] of ['198.51.100.10', '198.51.100.11', null].entries()) {
        const response = await h.request('/api/redeem', 'owner', { code: `CODE202${6+i}`, turnstileToken: `metadata-${i}` }, ORIGIN, ip, '203.0.113.99')
        expect(response.status).toBe(200); expect(await response.json()).toEqual({ credits: 10, expiresAt: null, balance: 10*(i+1) })
      }
      expect(h.calls.filter(call => call.startsWith('redeem-ip:'))).toEqual(['redeem-ip:198.51.100.10', 'redeem-ip:198.51.100.11', 'redeem-ip:local'])
      expect(h.captchaIps).toEqual(['198.51.100.10', '198.51.100.11', undefined]); expect(h.metadataReads()).toBe(3)
      expect(await h.deps.billing.balance('owner')).toBe(30); expect(await h.deps.billing.balance('other')).toBe(0)
      expect(await h.database.query('SELECT delta,idempotency_key FROM credit_ledger ORDER BY idempotency_key')).toEqual([6,7,8].map(n => ({ delta: 10, idempotency_key: `redeem:CODE202${n}:owner` })))
      expect(await h.database.query('SELECT remaining FROM credit_grants ORDER BY id')).toEqual([{ remaining: 10 }, { remaining: 10 }, { remaining: 10 }])
      expect(await h.database.query('SELECT code,used_count FROM redeem_codes ORDER BY code')).toEqual([6,7,8].map(n => ({ code: `CODE202${n}`, used_count: 1 })))
    } finally { await h.close() }
  })
  it('真实会话本人分页和到期边界，不能通过query切换账户', async () => {
    const h = await setup(backend)
    try {
      await grant(h, 'expired', '2000-01-01')
      await grant(h, 'future', '2099-01-01')
      await grant(h, 'forever', null)
      await grant(h, 'other', '2099-02-01', 'other')
      for (let i = 0; i < 51; i++) await h.database.execute(`INSERT INTO credit_ledger(id,user_id,delta,reason,idempotency_key,created_at)
        VALUES ('page-${i}','owner',0,'admin_adjust','page-${i}','2035-01-01')`)
      const first = await (await h.request('/api/credits/ledger?userId=other')).json() as LedgerResponse
      expect(first.balance).toBe(6)
      expect(first.entries).toHaveLength(50)
      const second = await (await h.request('/api/credits/ledger?page=2')).json() as LedgerResponse
      expect(second.entries).toHaveLength(4)
      const other = await (await h.request('/api/credits/ledger', 'other')).json() as LedgerResponse
      expect(other.entries).toHaveLength(1)
      expect([...first.entries, ...second.entries].map(row => row.id)).not.toContain(other.entries[0].id)
      expect(other.balance).toBe(2)
      expect(await (await h.request('/api/credits/expiring')).json()).toEqual({ expiring: [{ credits: 2, expiresAt: '2099-01-01' }] })
    } finally { await h.close() }
  })

  it('暂停邀请不生成邀请码，配置按请求读取，并发认领只有一个赢家码', async () => {
    const h = await setup(backend)
    try {
      h.settings.referralRewardCredits = 0
      expect(await (await h.request('/api/referral')).json()).toEqual({ enabled: false })
      expect(await h.database.query("SELECT referral_code FROM users WHERE id='owner'")).toEqual([{ referral_code: null }])
      h.settings.referralRewardCredits = 5
      await h.database.execute(`INSERT INTO referrals(invitee_id,inviter_id,status,reward_credits,created_at)
        VALUES ('other','owner','rewarded',7,'2026-01-01'),('owner','other','rewarded',99,'2026-01-01')`)
      const results = await Promise.all([h.request('/api/referral'), h.request('/api/referral')])
      const cards = await Promise.all(results.map(response => response.json())) as { code: string; url: string }[]
      expect(cards[0]).toMatchObject({ enabled: true, rewardCredits: 5, invited: 1, rewarded: 1, credits: 7 })
      expect(cards[0].code).toBe(cards[1].code)
      expect(cards[0].url).toBe(`${ORIGIN}/i/${cards[0].code}`)
      const link = await h.request(`/i/${cards[0].code}`, '')
      expect(link.status).toBe(302)
      expect(link.headers.get('location')).toBe('/?ref=invite')
      expect(link.headers.get('x-robots-tag')).toBe('noindex')
      expect(link.headers.get('set-cookie')).toContain('HttpOnly')
      expect(link.headers.get('set-cookie')).toContain('Secure')
      expect(link.headers.get('set-cookie')).toContain('SameSite=Lax')
      h.settings.referralRewardCredits = 0
      expect((await h.request(`/i/${cards[0].code}`, '')).headers.get('set-cookie')).toBeNull()
    } finally { await h.close() }
  })

  it('双来源邀请链接及回跳固定网站，不使用API请求来源', async () => {
    const website = 'https://website.example'
    const h = await setup(backend, website)
    try {
      const card = await (await h.request('/api/referral')).json() as { code: string; url: string }
      expect(card.url).toBe(`${website}/i/${card.code}`)
      const response = await h.request(`/i/${card.code}?next=https://untrusted.example`, '')
      expect(response.status).toBe(302)
      expect(response.headers.get('location')).toBe(`${website}/?ref=invite`)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('x-robots-tag')).toBe('noindex')
      expect(response.headers.get('set-cookie')).toContain(`vt_ref=${card.code}`)
    } finally { await h.close() }
  })

  it('真实兑换只入账一次，返回native新余额，先双限流再验证码', async () => {
    const h = await setup(backend)
    try {
      const body = { code: 'code-2026', turnstileToken: 'token', userId: 'other' }
      const response = await h.request('/api/redeem', 'owner', body)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ credits: 10, expiresAt: null, balance: 10 })
      expect(h.calls).toEqual(['redeem:owner', 'redeem-ip:192.0.2.1', 'captcha:token'])
      expect((await h.request('/api/redeem', 'owner', body)).status).toBe(409)
      expect(await h.database.query('SELECT idempotency_key,delta FROM credit_ledger')).toEqual([{ idempotency_key: 'redeem:CODE2026:owner', delta: 10 }])
      expect(await h.deps.billing.balance('owner')).toBe(10)
      expect(await h.deps.billing.balance('other')).toBe(0)
      expect(await h.database.query('SELECT used_count FROM redeem_codes')).toEqual([{ used_count: 1 }])
    } finally { await h.close() }
  })

  it('匿名、CSRF、格式及Captcha拒绝不兑换，顺序和限流拒绝保持', async () => {
    const h = await setup(backend)
    try {
      expect((await h.request('/api/credits/ledger', '')).status).toBe(401)
      expect((await h.request('/api/redeem', 'owner', { code: 'CODE2026' }, 'http://other.test')).status).toBe(403)
      expect(h.calls).toEqual([])
      expect((await h.request('/api/redeem', 'owner', { code: '!' })).status).toBe(400)
      expect(h.calls).toEqual(['redeem:owner', 'redeem-ip:192.0.2.1'])
      h.calls.length = 0
      h.denyCaptcha()
      expect((await h.request('/api/redeem', 'owner', { code: 'CODE2026', turnstileToken: 'bad' })).status).toBe(400)
      expect(h.calls).toEqual(['redeem:owner', 'redeem-ip:192.0.2.1', 'captcha:bad'])
      h.calls.length = 0
      h.denyLimit()
      expect((await h.request('/api/redeem', 'owner', { code: 'CODE2026' })).status).toBe(429)
      expect(h.calls).toEqual(['redeem:owner'])
      expect(await h.database.query('SELECT used_count FROM redeem_codes')).toEqual([{ used_count: 0 }])
      expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
    } finally { await h.close() }
  })
})
