import type { HttpAppContext as AppContext } from '../http-context'
import type { Pool } from 'pg'
import { site, sellingPlans } from '#/config/site'
import { createAdminRoutes, type AdminRouteDependencies } from '../admin'

import type { NativeConfiguration } from '../../runtime/native-config'
import type { NotificationDependencies } from '../notifications'
import type { HttpStorageCapability } from './storage'
import { createProviderProbes, type ProbeStorage } from '../probes'
import { createNativeAdminQueries } from './native-admin-queries'
import { createNativeAdminActions } from './native-admin-actions'
import { nativeConfigIssues } from './native-config-summary'
import type { createNativeServices } from './native-services'
import { createPostgresTakedownResolutionDependencies } from './postgres-takedown-resolution'
import { createPostgresAdminRedeemQueryStore } from './database/admin-redeem-query-store'
import { createPostgresAdminRedeemStore } from './database/postgres-admin-redeem-store'
import { createPostgresSettingsSaveStore } from './database/postgres-settings-save-store'
import { createPostgresAdminStatsStore } from './database/admin-stats-store'
import { createPostgresAdminEmailQueryStore } from './database/admin-email-query-store'
import { createPostgresAdminAuditStore } from './database/admin-audit-store'

/** 完整19字段组装后才挂完整后台；宿主持有连接与对象能力，本工厂不新建资源。 */
export function createNativeAdminRoutes(resources: { pool: Pool; storage: HttpStorageCapability & Pick<ProbeStorage, 'head'> },
  configuration: NativeConfiguration, services: ReturnType<typeof createNativeServices>, notifications: NotificationDependencies) {
  const { pool, storage } = resources, queries = createNativeAdminQueries(resources)
  const actions = createNativeAdminActions(pool, services, notifications), audit = createPostgresAdminAuditStore(pool)
  const catalog = { packageIds: site.packages.map(row => row.id), planIds: sellingPlans.map(row => row.id), siteDomain: site.domain }
  const paymentProvider = configuration.payment.PAYMENT_PROVIDER
  if (!paymentProvider) throw new Error('Missing parsed payment provider')
  const configSummary = (provider: string) => nativeConfigIssues(configuration, catalog, provider)
  const concrete = createProviderProbes({ ...configuration.payment, ...configuration.video, ...configuration.moderation }, services.providerFor)
  // 沿原probe按密钥名称脱敏政策，另明确连接URL中的密码，避免驱动报错泄漏私有信息。
  const connectionPassword = (value: string) => decodeURIComponent(new URL(value).password)
  const secrets = { ...configuration.payment, ...configuration.video, ...configuration.moderation,
    SESSION_SECRET: configuration.session.secret, R2_ACCESS_KEY_ID: configuration.storage.accessKeyId,
    R2_SECRET_ACCESS_KEY: configuration.storage.secretAccessKey, DATABASE_PASSWORD: connectionPassword(configuration.databaseUrl),
    REDIS_PASSWORD: connectionPassword(configuration.redisUrl), GOOGLE_CLIENT_SECRET: configuration.google.oauth?.clientSecret,
    TURNSTILE_SECRET_KEY: configuration.turnstile.TURNSTILE_SECRET_KEY, DODO_WEBHOOK_SECRET: configuration.webhooks.dodoWebhookSecret,
    STRIPE_WEBHOOK_SECRET: configuration.webhooks.stripeWebhookSecret, RESEND_API_KEY: configuration.notifications.email.resendApiKey }
  const dependencies: AdminRouteDependencies = {
    ...queries,
    users: { ...queries.users, mutation: actions.users }, orders: { ...queries.orders, ...actions.orders },
    generations: { ...queries.generations, actions: actions.generations },
    takedowns: { ...queries.takedowns, actions: createPostgresTakedownResolutionDependencies({ database: pool, objects: storage, notifications }) },
    redeem: { query: createPostgresAdminRedeemQueryStore(pool), write: createPostgresAdminRedeemStore(pool) },
    settings: { store: services.settings.store, save: createPostgresSettingsSaveStore(pool), paymentProvider,
      // 与默认Workers同样只检查所选收款商自身错误，不能被无关诊断阻止切换。
      providerProblems: provider => configSummary(provider).filter(issue => issue.level === 'error'
        && (issue.key === 'PAYMENT_PROVIDER' || issue.key.startsWith(`${provider.toUpperCase()}_`))).map(issue => issue.message) },
    stats: { store: createPostgresAdminStatsStore(pool), readSettings: services.loadSettings, configSummary },
    probes: { audit, probe: { cache: services.cache,
      storage: { put: (key, body) => storage.put(key, new Response(body).body!, 'text/plain'),
        head: key => storage.head(key), delete: key => storage.delete(key) },
      email: notifications.email.config, paymentOverride: async () => (await services.loadSettings()).paymentProvider,
      providers: concrete.providers, labels: { storage: 'S3', kv: 'Redis', email: 'Email', ...concrete.labels }, secrets } },
    emails: { query: { store: createPostgresAdminEmailQueryStore(pool), emailConfigured: () => Boolean(notifications.email.config()) },
      actions: { email: notifications.email, audit } },
  }
  return createAdminRoutes<AppContext>(dependencies)
}
