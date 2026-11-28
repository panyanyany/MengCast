import { rateLimit } from './workers-http'
import { getWorkersOrderProvider as getOrderProvider } from './workers-payment-providers'
import { createD1SubscriptionAccountStore } from './database/subscription-account-store'

import type { AppContext } from '../types'

import * as shared from '../routes/subscriptions'
import type { SubscriptionRouteDependencies } from '../routes/subscriptions'

function defaultDependencies(env: Env): SubscriptionRouteDependencies { return ({
    store: createD1SubscriptionAccountStore(env.DB), providerFor: id => getOrderProvider(env, id),
    limit: key => rateLimit(env.AUTH_LIMITER, key), siteUrl: env.SITE_URL,
  }) }

/** Workers逐请求装配，显式能力继续调用同一公共工厂。 */
export function createSubscriptionRoutes(provided?: SubscriptionRouteDependencies) {
  return shared.createSubscriptionRoutes<AppContext>(provided ?? (c => defaultDependencies(c.env)))
}

export const subscriptionRoutes = createSubscriptionRoutes()
