import { rateLimit } from './workers-http'
import { getWorkersPaymentProvider as getPaymentProvider } from './workers-payment-providers'

import { createD1CheckoutStore } from './database/checkout-store'
import { createD1SubscriptionAccountStore } from './database/subscription-account-store'

import { getSettings } from './workers-settings'

import type { AppContext } from '../types'

import { createCheckoutRoutes as createSharedRoutes, type CheckoutRouteDependencies } from '../routes/checkout'

function defaultDependencies(env: Env): CheckoutRouteDependencies {
  return { checkout: createD1CheckoutStore(env.DB), subscriptions: createD1SubscriptionAccountStore(env.DB),
    loadSettings: () => getSettings(env), providerFor: override => getPaymentProvider(env, override),
    trustedMetadata: request => ({ country: request.headers.get('cf-ipcountry') }),
    limit: key => rateLimit(env.AUTH_LIMITER, key), siteUrl: env.SITE_URL }
}

/** Workers默认入口逐请求装配；完整显式能力也复用同一公共工厂。 */
export function createCheckoutRoutes(provided?: CheckoutRouteDependencies) {
  return createSharedRoutes<AppContext>(provided ?? (c => defaultDependencies(c.env)))
}

export const checkoutRoutes = createCheckoutRoutes()
