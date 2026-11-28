import { googleClientId } from '../google'

import { getSettings } from './workers-settings'
import { turnstileSiteKey } from '../turnstile'
import type { AppContext } from '../types'
import { isProduction } from '../util'
import { createSessionRoutes as createSharedRoutes, type SessionRouteDependencies } from '../routes/session'

function defaultDependencies(env: Env): SessionRouteDependencies {
  return { loadSettings: () => getSettings(env), config: {
    googleClientId: googleClientId(env) ?? null, devLogin: !isProduction(env),
    paymentProvider: env.PAYMENT_PROVIDER, turnstileSiteKey: turnstileSiteKey(env),
  } }
}

/** Workers默认入口逐请求装配；完整显式能力也复用同一公共工厂。 */
export function createSessionRoutes(provided?: SessionRouteDependencies) {
  return createSharedRoutes<AppContext>(provided ?? (c => defaultDependencies(c.env)))
}
