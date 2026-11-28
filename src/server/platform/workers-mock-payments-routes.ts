import type { MockPaymentRouteDependencies, MockPaymentLocalPolicy } from '../routes/mock-payments'

import { createWorkersPaymentDependencies } from './workers-payment-events'
import { mockPaidKey } from '../payments'
import { createD1BillingQueryStore } from './database/billing-query-store'
import { createD1SubscriptionAccountStore } from './database/subscription-account-store'

import type { AppContext } from '../types'

import { createMockPaymentRoutes as shared } from '../routes/mock-payments'
import { isProduction } from '../util'

function dependencies(env: Env): MockPaymentRouteDependencies {
  return {
    billing: createD1BillingQueryStore(env.DB), account: createD1SubscriptionAccountStore(env.DB), payment: createWorkersPaymentDependencies(env),
    savePaidLookup: (orderId, event) => env.KV.put(mockPaidKey(orderId), JSON.stringify(event), { expirationTtl: 86400 }),
  }
}
/** Workers默认开发工具使用同一可信门禁，显式原生能力必须和策略一起提供。 */
export function createMockPaymentRoutes(provided?: MockPaymentRouteDependencies, policy?: MockPaymentLocalPolicy) {
  return shared<AppContext>(provided ?? (c => dependencies(c.env)),
    policy ?? (c => ({ production: isProduction(c.env), trustedClientIp: request => request.headers.get('cf-connecting-ip') })))
}
export const mockPaymentRoutes = createMockPaymentRoutes()
