import { enqueueJob } from '../jobs'
import { jobToken } from '../media'
import { processPaymentEvent } from '../orders'
import { createWorkersPaymentDependencies } from './workers-payment-events'

import { waffoEnvironment } from '../payments/waffo'
import type { AppContext } from '../types'

import * as shared from '../routes/webhooks'
import type { WebhookRouteDependencies } from '../routes/webhooks'

function defaultDependencies(env: Env): WebhookRouteDependencies {
  return {
    fulfill: (provider, event, raw) => processPaymentEvent(createWorkersPaymentDependencies(env), provider, event, raw),
    waffoEnvironment: waffoEnvironment(env), dodoWebhookSecret: env.DODO_WEBHOOK_SECRET,
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET, stripeEnvironment: env.STRIPE_ENVIRONMENT,
    stripeApi: { STRIPE_SECRET_KEY: env.STRIPE_SECRET_KEY },
    expectedJobToken: generationId => jobToken(env, generationId),
    enqueuePoll: generationId => enqueueJob(env, { kind: 'poll', generationId }),
  }
}

/** Workers逐请求装配，显式能力继续调用同一公共工厂。 */
export function createWebhookRoutes(provided?: WebhookRouteDependencies) {
  return shared.createWebhookRoutes<AppContext>(provided ?? (c => defaultDependencies(c.env)))
}

export const webhookRoutes = createWebhookRoutes()
