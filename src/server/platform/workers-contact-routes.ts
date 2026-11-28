import { createD1ContactMessageStore } from './database/contact-message-store'
import { createD1TakedownCreateStore } from './database/takedown-create-store'
import { Hono } from 'hono'

import { rateLimit } from './workers-http'
import { notifyContactMessage, notifyTakedownCreated } from './workers-notifications'

import { verifyTurnstile } from '../turnstile'
import type { AppContext } from '../types'

import * as shared from '../routes/contact'
import type { ContactMessageRouteDependencies, TakedownRouteDependencies } from '../routes/contact'

function defaultTakedownDependencies(env: Env): TakedownRouteDependencies {
  return {
    trustedMetadata: request => ({ clientIp: request.headers.get('cf-connecting-ip') }),
    create: { store: createD1TakedownCreateStore(env.DB), notify: report => notifyTakedownCreated(env, report) },
    limit: key => rateLimit(env.AUTH_LIMITER, key),
    verifyTurnstile: (token, ip) => verifyTurnstile(env, token, ip),
  }
}

function defaultDependencies(env: Env): ContactMessageRouteDependencies {
  return {
    trustedMetadata: request => ({ clientIp: request.headers.get('cf-connecting-ip') }),
    store: createD1ContactMessageStore(env.DB), limit: key => rateLimit(env.AUTH_LIMITER, key),
    verifyTurnstile: (token, ip) => verifyTurnstile(env, token, ip),
    notify: message => notifyContactMessage(env, message),
  }
}

/** Workers逐请求装配，显式能力继续调用同一公共工厂。 */
export function createContactMessageRoutes(provided?: ContactMessageRouteDependencies) {
  return shared.createContactMessageRoutes<AppContext>(provided ?? (c => defaultDependencies(c.env)))
}

/** Workers逐请求装配，显式能力继续调用同一公共工厂。 */
export function createTakedownRoutes(provided?: TakedownRouteDependencies) {
  return shared.createTakedownRoutes<AppContext>(provided ?? (c => defaultTakedownDependencies(c.env)))
}

export const contactRoutes = new Hono<AppContext>().route('/', createContactMessageRoutes()).route('/', createTakedownRoutes())
