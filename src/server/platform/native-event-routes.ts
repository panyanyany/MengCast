import { Hono } from 'hono'
import type { Pool } from 'pg'
import { createContactMessageRoutes, createTakedownRoutes } from '../routes/contact'
import { createWebhookRoutes, type WebhookRouteDependencies } from '../routes/webhooks'
import { createPostgresContactMessageStore } from './database/contact-message-store'
import { createPostgresTakedownCreateStore } from './database/takedown-create-store'
import { createRedisRateLimit } from './redis-rate-limit'
import type { ApiRedis } from './redis-api'
import type { QueueCapability } from './contracts'
import type { createNativeServices } from './native-services'
import { createNativePayment } from './native-payment'
import { notifyContactMessage, notifyTakedownCreated, type NotificationDependencies } from '../notifications'
import { processPaymentEvent } from '../orders'
import { waffoEnvironment } from '../payments/waffo'
import { jobToken, type MediaSigningConfiguration } from '../media-signatures'
import { verifyTurnstile, type TurnstileConfiguration } from '../turnstile'
import type { HttpAppContext as AppContext } from '../http-context'
import { ApiError } from '../util'

/** 联系/举报及六回调共用真实领域服务；签名和原始事件归既有路由验证。 */
export function createNativeEventRoutes(resources: { pool: Pool; redis: ApiRedis; queue: QueueCapability },
  services: ReturnType<typeof createNativeServices>, notifications: NotificationDependencies, configuration: {
    project: string; signing: MediaSigningConfiguration; turnstile: TurnstileConfiguration
    webhooks: Pick<WebhookRouteDependencies, 'dodoWebhookSecret' | 'stripeWebhookSecret' | 'stripeEnvironment'>
    limit: { count: number; seconds: number }
    trustedMetadata(request: Request): { clientIp: string | null }
  }) {
  const limiter = createRedisRateLimit(resources.redis, configuration.project, 'auth', configuration.limit.count, configuration.limit.seconds)
  const policy = { trustedMetadata: configuration.trustedMetadata,
    limit: async (key: string) => { if (!(await limiter.limit(key)).success) throw new ApiError(429, 'rate_limited') },
    verifyTurnstile: (token: string | undefined, ip: string | undefined) => verifyTurnstile(configuration.turnstile, token, ip) }
  const contact = new Hono<AppContext>()
  contact.route('/', createContactMessageRoutes<AppContext>({ ...policy, store: createPostgresContactMessageStore(resources.pool),
    notify: message => notifyContactMessage(notifications, message) }))
  contact.route('/', createTakedownRoutes<AppContext>({ ...policy, create: { store: createPostgresTakedownCreateStore(resources.pool),
    notify: report => notifyTakedownCreated(notifications, report) } }))
  const payment = createNativePayment(resources.pool, services, notifications), config = services.payment.configuration
  return { contact, webhooks: createWebhookRoutes<AppContext>({
    fulfill: (provider, event, raw) => processPaymentEvent(payment, provider, event, raw),
    waffoEnvironment: waffoEnvironment(config), dodoWebhookSecret: configuration.webhooks.dodoWebhookSecret,
    stripeWebhookSecret: configuration.webhooks.stripeWebhookSecret, stripeEnvironment: configuration.webhooks.stripeEnvironment,
    stripeApi: { STRIPE_SECRET_KEY: config.STRIPE_SECRET_KEY }, expectedJobToken: id => jobToken(configuration.signing, id),
    enqueuePoll: id => resources.queue.enqueue({ kind: 'poll', generationId: id }),
  }) }
}
