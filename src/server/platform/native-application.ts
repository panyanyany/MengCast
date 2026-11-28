import { createNativeOutputProcessing } from './native-output-processing'
import type { OutputStorage } from '../generations/output-storage'
import type { HttpAppContext as AppContext } from '../http-context'
import { createNativeUmami } from './native-umami'
import type { Pool } from 'pg'
import type { NativeConfiguration } from '../../runtime/native-config'
import { createApp } from '../http-application'
import { createNativeHealthProbe } from './native-health'
import { createDevMaintenanceRoutes } from '../routes/dev-maintenance'

import { createNativeServices } from './native-services'
import { createNativeNotifications } from './native-notifications'
import { createNativeReadBillingRoutes } from './native-read-billing-routes'
import { createNativeAccountRoutes } from './native-account-routes'
import { createNativeMediaRoutes } from './native-media-routes'
import { createNativeEventRoutes } from './native-event-routes'
import { createNativeAdminRoutes } from './native-admin-routes'
import { createPostgresDevMaintenance } from './postgres-dev-maintenance'
import type { ApiRedis } from './redis-api'
import type { QueueCapability } from './contracts'
import type { HttpStorageCapability, ObjectListCapability } from './storage'
import type { PostgresDumpConnection } from './postgres-dump'

/** 完整应用只组合已拥有资源，不监听端口，不启动消费者或定时器。 */
export function createNativeApplication(resources: { pool: Pool; redis: ApiRedis; queue: QueueCapability;
  outputStorage: OutputStorage; storage: HttpStorageCapability & ObjectListCapability & { head(key: string): Promise<{ size: number } | null> } },
configuration: Readonly<NativeConfiguration>, host: {
  trustedMetadata(request: Request): { clientIp: string | null; country: string | null }
  dump: { connection: PostgresDumpConnection; schema: string }
}) {
  const paymentProvider = configuration.payment.PAYMENT_PROVIDER
  if (!paymentProvider) throw new Error('Missing parsed payment provider')
  const services = createNativeServices({ database: resources.pool, redis: resources.redis }, configuration)
  const notifications = createNativeNotifications(resources.pool, configuration.notifications)
  const signing = { SITE_URL: configuration.public.apiUrl, SESSION_SECRET: configuration.session.secret,
    APP_ENV: configuration.payment.APP_ENV }
  const accounts = createNativeAccountRoutes(resources, services, {
    project: configuration.project, siteUrl: configuration.public.siteUrl, production: configuration.production,
    secureCookie: configuration.session.secureCookie, cookieName: configuration.session.cookieName,
    sessionSecret: configuration.session.secret, adminEmails: configuration.notifications.adminEmails,
    googleClientId: configuration.google.clientId, googleOAuth: configuration.google.oauth,
    limit: configuration.limits.auth, trustedMetadata: host.trustedMetadata,
  })
  const reading = createNativeReadBillingRoutes(resources, services, notifications, {
    project: configuration.project, siteUrl: configuration.public.siteUrl, production: configuration.production,
    secureCookie: configuration.session.secureCookie, indexable: configuration.payment.APP_ENV === 'production',
    client: { googleClientId: configuration.google.clientId, devLogin: !configuration.production,
      paymentProvider, turnstileSiteKey: configuration.turnstile.TURNSTILE_SITE_KEY ?? null },
    turnstile: configuration.turnstile, authLimit: configuration.limits.auth,
    diagnosticsLimit: configuration.limits.diagnostics, trustedMetadata: host.trustedMetadata,
  })
  const media = createNativeMediaRoutes(resources, services, notifications, {
    trustedClientIp: request => host.trustedMetadata(request).clientIp,
    project: configuration.project, moderation: configuration.moderation, video: configuration.video, signing,
    uploadLimit: configuration.limits.upload, generationLimit: configuration.limits.generation,
  })
  const events = createNativeEventRoutes(resources, services, notifications, {
    project: configuration.project, signing, turnstile: configuration.turnstile, webhooks: configuration.webhooks,
    limit: configuration.limits.auth, trustedMetadata: host.trustedMetadata,
  })
  const development = createPostgresDevMaintenance(resources, services, {
    prepareOutput: createNativeOutputProcessing(resources.storage,resources.outputStorage,{ ...configuration.moderation,...configuration.outputModeration },configuration.public.siteUrl),
    ...configuration.notifications, project: configuration.project, video: configuration.video, dump: host.dump,
  })
  const app = createApp({ health: createNativeHealthProbe(resources.pool, resources.redis), routers: { ...reading, ...media, ...events,
    auth: accounts.auth, account: accounts.account,
    admin: createNativeAdminRoutes(resources, configuration, services, notifications),
    devMaintenance: createDevMaintenanceRoutes<AppContext>(development, { production: configuration.production,
      trustedClientIp: request => host.trustedMetadata(request).clientIp }),
  }, security: { trustedOrigins: configuration.trustedOrigins, readSession: accounts.readSession } })
  const umami = createNativeUmami(configuration.umami, configuration.public.siteUrl, {
    trustedClientIp: request => host.trustedMetadata(request).clientIp,
  })
  app.all('/s/*', async c => await umami(c.req.raw) ?? c.notFound())
  return { app, services, notifications }
}
