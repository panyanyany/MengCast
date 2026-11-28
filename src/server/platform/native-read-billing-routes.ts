import type { HttpAppContext as AppContext } from '../http-context'
import { createNativePayment } from './native-payment'
import type { Pool } from 'pg'
import type { ClientConfig } from '#/shared/contracts'
import { createSessionRoutes } from '../routes/session'
import { createDiagnosticsRoutes } from '../routes/diagnostics'
import { createCreditRoutes } from '../routes/credits'

import { createCheckoutRoutes } from '../routes/checkout'
import { createSubscriptionRoutes } from '../routes/subscriptions'
import { createOrderRoutes } from '../routes/orders'
import { createMockPaymentRoutes } from '../routes/mock-payments'

import { createSeoRoutes } from '../seo'

import { createPostgresBillingQueryStore } from './database/billing-query-store'
import { createPostgresReferralQueryStore } from './database/referral-query-store'
import { createPostgresRedeemStore } from './database/postgres-redeem-store'
import { createPostgresCheckoutStore } from './database/checkout-store'
import { createPostgresSubscriptionAccountStore } from './database/subscription-account-store'
import { createPostgresReconcileStore } from './database/reconcile-store'
import { createPostgresVisitStatsStore } from './database/visit-stats-store'
import { createRedisRateLimit } from './redis-rate-limit'
import type { ApiRedis } from './redis-api'
import type { createNativeServices } from './native-services'
import { getOrderProvider } from '../payments'
import type { NotificationDependencies } from '../notifications'
import { reconcileOrder } from '../reconcile'
import { verifyTurnstile, type TurnstileConfiguration } from '../turnstile'
import { ApiError } from '../util'

/** 普通读取与账单完整能力装配；不建立连接，也不创建消费者或后台任务。 */
export function createNativeReadBillingRoutes(resources: { pool: Pool; redis: ApiRedis },
  services: ReturnType<typeof createNativeServices>, notifications: NotificationDependencies, configuration: {
    project: string; siteUrl: string; production: boolean; secureCookie: boolean; indexable: boolean
    client: Omit<ClientConfig, 'notice'>
    turnstile: TurnstileConfiguration
    authLimit: { count: number; seconds: number }
    diagnosticsLimit: { count: number; seconds: number }
    trustedMetadata(request: Request): { clientIp: string | null; country: string | null }
  }) {
  const billing = createPostgresBillingQueryStore(resources.pool)
  const account = createPostgresSubscriptionAccountStore(resources.pool)
  const auth = createRedisRateLimit(resources.redis, configuration.project, 'auth', configuration.authLimit.count, configuration.authLimit.seconds)
  const diagnostics = createRedisRateLimit(resources.redis, configuration.project, 'diagnostics', configuration.diagnosticsLimit.count, configuration.diagnosticsLimit.seconds)
  const limit = async (key: string) => { if (!(await auth.limit(key)).success) throw new ApiError(429, 'rate_limited') }
  const providerFor = (id: string) => getOrderProvider(services.payment, id)
  const payment = createNativePayment(resources.pool, services, notifications)
  return {
    session: createSessionRoutes<AppContext>({ loadSettings: services.loadSettings, config: configuration.client }),
    diagnostics: createDiagnosticsRoutes<AppContext>({ store: createPostgresVisitStatsStore(resources.pool), limit: async key => (await diagnostics.limit(key)).success,
      trustedMetadata: request => { const metadata = configuration.trustedMetadata(request); return { ...metadata, clientIp: metadata.clientIp ?? 'local' } } }),
    credits: createCreditRoutes<AppContext>({ websiteUrl: configuration.siteUrl, billing, referral: createPostgresReferralQueryStore(resources.pool),
      redeem: createPostgresRedeemStore(resources.pool), loadSettings: services.loadSettings, trustedMetadata: configuration.trustedMetadata,
      limit, verifyTurnstile: (token, ip) => verifyTurnstile(configuration.turnstile, token, ip), secureCookie: configuration.secureCookie }),
    checkout: createCheckoutRoutes<AppContext>({ checkout: createPostgresCheckoutStore(resources.pool), subscriptions: account,
      loadSettings: services.loadSettings, providerFor: services.providerFor, trustedMetadata: configuration.trustedMetadata, limit, siteUrl: configuration.siteUrl }),
    subscriptions: createSubscriptionRoutes<AppContext>({ store: account, providerFor, limit, siteUrl: configuration.siteUrl }),
    orders: createOrderRoutes<AppContext>({ billing, limit, reconcile: (order, options) => reconcileOrder({
      store: createPostgresReconcileStore(resources.pool), providerFor, payment }, order, options) }),
    mockPayments: createMockPaymentRoutes<AppContext>({ billing, account, payment,
      savePaidLookup: (id, event) => services.payment.mockPaidLookup.save(id, event) }, {
      production: configuration.production, trustedClientIp: request => configuration.trustedMetadata(request).clientIp }),
    seo: createSeoRoutes<AppContext>({ indexable: configuration.indexable }),
  }
}
