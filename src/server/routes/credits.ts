import type { HttpAppContext } from '../http-context'
import { resolveHttpDependencies, type HttpDependencies } from '../http-dependencies'
import { Hono } from 'hono'
import { setCookie } from 'hono/cookie'
import type { BillingQueryStore } from '../billing-query-store'
import { pageParams, readJson, requireUser } from '../http'

import { normalizeCode, redeemCode } from '../redeem'
import type { RedeemStore } from '../redeem-store'
import type { ReferralQueryStore } from '../referral-query-store'
import { REFERRAL_COOKIE, ensureReferralCode, normalizeReferralCode, referralSummary } from '../referrals'
import { referralActive, type RuntimeSettings } from '../settings'

import { ApiError, nowIso } from '../util'

/** 原生HTTP只使用具体能力；配置在每次请求读取，不冻结为启动快照。 */
export interface CreditRouteDependencies {
  billing: BillingQueryStore
  referral: ReferralQueryStore
  redeem: RedeemStore
  loadSettings(): Promise<RuntimeSettings>
  trustedMetadata(request: Request): { clientIp: string | null }
  limit(key: string): Promise<void>
  verifyTurnstile(token: string | undefined, ip: string | undefined): Promise<void>
  websiteUrl: string
  secureCookie: boolean
}

/** 会话和CSRF由宿主检查，账户身份始终来自可信会话。 */
export function createCreditRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<CreditRouteDependencies, E>) {
  const routes = new Hono<E>()
  routes.get('/api/credits/ledger', async (c) => {
    const user = requireUser(c)
    const { limit, offset } = pageParams(c)
    const deps = resolveHttpDependencies(provided, c)
    return c.json({ balance: user.credits, entries: await deps.billing.listLedger(user.id, limit, offset) })
  })
  routes.get('/api/credits/expiring', async (c) => {
    const user = requireUser(c)
    const deps = resolveHttpDependencies(provided, c)
    return c.json({ expiring: await deps.billing.listExpiring(user.id, nowIso()) })
  })
  routes.get('/i/:code', async (c) => {
    const code = normalizeReferralCode(c.req.param('code'))
    const deps = resolveHttpDependencies(provided, c)
    if (code && referralActive(await deps.loadSettings())) {
      setCookie(c, REFERRAL_COOKIE, code, { httpOnly: true, secure: deps.secureCookie, sameSite: 'Lax', path: '/', maxAge: 30 * 86400 })
    }
    c.header('X-Robots-Tag', 'noindex')
    c.header('Cache-Control', 'no-store')
    // API域先设置自身登录会消费的邀请Cookie，再回固定网站；单来源保留原相对地址。
    const website = new URL(deps.websiteUrl).origin
    return c.redirect(website === new URL(c.req.url).origin ? '/?ref=invite' : `${website}/?ref=invite`, 302)
  })
  routes.get('/api/referral', async (c) => {
    const user = requireUser(c)
    const deps = resolveHttpDependencies(provided, c)
    const { referralRewardCredits } = await deps.loadSettings()
    if (referralRewardCredits <= 0) return c.json({ enabled: false })
    const code = await ensureReferralCode(deps.referral, user.id)
    return c.json({ enabled: true, code, url: `${new URL(deps.websiteUrl).origin}/i/${code}`,
      rewardCredits: referralRewardCredits, ...(await referralSummary(deps.referral, user.id)) })
  })
  routes.post('/api/redeem', async (c) => {
    const user = requireUser(c)
    const deps = resolveHttpDependencies(provided, c)
    // 原生宿主只信任连接层元数据，缺失时不回退请求头。
    const ip = deps.trustedMetadata(c.req.raw).clientIp ?? undefined
    // 保留双限流、格式校验、验证码、兑换的顺序，拒绝时不产生账务写入。
    await deps.limit(`redeem:${user.id}`)
    await deps.limit(`redeem-ip:${ip ?? 'local'}`)
    const body = await readJson<{ code: string; turnstileToken: string }>(c)
    const code = normalizeCode(body.code)
    if (!code) throw new ApiError(400, 'invalid_code')
    await deps.verifyTurnstile(body.turnstileToken, ip)
    const result = await redeemCode(deps.redeem, user.id, code)
    return c.json({ ...result, balance: await deps.billing.balance(user.id) })
  })
  return routes
}


