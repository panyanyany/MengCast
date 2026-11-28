import type { Context } from 'hono'
import type { HttpAppContext } from '../http-context'
import { resolveHttpDependencies, type HttpDependencies } from '../http-dependencies'
import { Hono } from 'hono'
import { isLocale, localePath } from '#/config/site'
import { readJson, requireUser } from '../http'

import { latestSubscription, publicSubscription, setCancelAtPeriodEnd, subscriptionRef, type SubscriptionDependencies } from '../subscriptions'

import { ApiError } from '../util'

export interface SubscriptionRouteDependencies extends SubscriptionDependencies {
  limit(key: string): Promise<void>
  siteUrl: string
}

/** 账单操作只用可信会话身份，默认Workers在请求时装配具体能力。 */
export function createSubscriptionRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<SubscriptionRouteDependencies, E>) {
  const routes = new Hono<E>()
  const dependencies = (c: Context<E>): SubscriptionRouteDependencies => resolveHttpDependencies(provided, c)
  
  routes.get('/api/subscription', async (c) => {
    const user = requireUser(c)
    const deps = dependencies(c)
    const sub = await latestSubscription(deps.store, user.id)
    const provider = sub ? deps.providerFor(sub.provider) : null
    return c.json({ subscription: sub ? publicSubscription(sub) : null,
      canResume: !!provider?.resumeSubscription, canPortal: !!provider?.portalUrl })
  })
  // 限流先于外部操作与本地状态写入，重复目标仍由服务保持幂等。
  for (const [path, cancel] of [['cancel', true], ['resume', false]] as const) {
    routes.post(`/api/subscription/${path}`, async (c) => {
      const user = requireUser(c)
      const deps = dependencies(c)
      await deps.limit(`subscription:${user.id}`)
      return c.json({ subscription: publicSubscription(await setCancelAtPeriodEnd(deps, user, cancel)) })
    })
  }
  routes.post('/api/subscription/portal', async (c) => {
    const user = requireUser(c)
    const deps = dependencies(c)
    await deps.limit(`subscription:${user.id}`)
    const body = await readJson<{ locale?: string }>(c)
    const sub = await latestSubscription(deps.store, user.id)
    if (!sub) throw new ApiError(404, 'subscription_not_found')
    const provider = deps.providerFor(sub.provider)
    if (!provider?.portalUrl) throw new ApiError(409, 'subscription_portal_unsupported')
    const locale = isLocale(body.locale) ? body.locale : 'en'
    const returnUrl = `${deps.siteUrl.replace(/\/$/, '')}${localePath(locale, '/dashboard/billing')}`
    return c.json({ url: await provider.portalUrl(subscriptionRef(sub, user), returnUrl) })
  })
  return routes
}

