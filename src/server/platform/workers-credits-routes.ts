import { isLocalDevRequest, rateLimit } from './workers-http'
import { createD1BillingQueryStore } from './database/billing-query-store'
import { createD1RedeemStore } from './database/d1-redeem-store'
import { createD1ReferralQueryStore } from './database/referral-query-store'

import { getSettings } from './workers-settings'
import { verifyTurnstile } from '../turnstile'
import type { AppContext } from '../types'
import { isProduction } from '../util'
import { createCreditRoutes as shared, type CreditRouteDependencies } from '../routes/credits'

/** 仅可信本地单来源开发使用实际监听来源；部署和双来源始终使用配置的网站。 */
function defaultDependencies(c: { env: Env; req: { url: string; header(name: string): string | undefined } }): CreditRouteDependencies {
  const env = c.env
  return {
    websiteUrl: !env.API_URL && isLocalDevRequest(c) ? new URL(c.req.url).origin : env.SITE_URL,
    trustedMetadata: request => ({ clientIp: request.headers.get('cf-connecting-ip') }),
    billing: createD1BillingQueryStore(env.DB), referral: createD1ReferralQueryStore(env.DB),
    redeem: createD1RedeemStore(env.DB), loadSettings: () => getSettings(env),
    limit: key => rateLimit(env.AUTH_LIMITER, key),
    verifyTurnstile: (token, ip) => verifyTurnstile(env, token, ip), secureCookie: isProduction(env),
  }
}

/** Workers逐请求装配完整能力；权限及验证码顺序仍由公共路由控制。 */
export function createCreditRoutes(provided?: CreditRouteDependencies) {
  return shared<AppContext>(provided ?? (c => defaultDependencies(c)))
}
export const creditRoutes = createCreditRoutes()
