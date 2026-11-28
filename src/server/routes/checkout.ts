import type { HttpAppContext } from '../http-context'
import { resolveHttpDependencies, type HttpDependencies } from '../http-dependencies'
import { Hono } from 'hono'
import { findPackage, findPlan, isLocale, localePath, sellingPlans } from '#/config/site'
import { requestAttribution } from '../attribution'
import type { CheckoutStore } from '../checkout-store'
import { readJson, requireUser } from '../http'

import type { PaymentProvider } from '../payments/types'

import { assertCheckoutOpen, type RuntimeSettings } from '../settings'

import type { SubscriptionAccountStore } from '../subscription-account-store'
import { ApiError, createId, nowIso } from '../util'

/** 原生下单仅组合具体订单、订阅、当前配置和支付商能力。 */
export interface CheckoutRouteDependencies {
  checkout: CheckoutStore
  subscriptions: SubscriptionAccountStore
  loadSettings(): Promise<RuntimeSettings>
  providerFor(override: string): PaymentProvider
  trustedMetadata(request: Request): { country: string | null }
  limit(key: string): Promise<void>
  siteUrl: string
}

/** 默认Workers入口延迟装配；配置按每次下单读取，不缓存启动快照。 */

/** 价格、账户及归因由服务器决定；外部收银台不与本地数据库组成事务。 */
export function createCheckoutRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<CheckoutRouteDependencies, E>) {
  const routes = new Hono<E>()
  routes.post('/api/checkout', async (c) => {
    const user = requireUser(c)
    const deps = resolveHttpDependencies(provided, c)
    const settings = await deps.loadSettings()
    assertCheckoutOpen(settings, user)
    await deps.limit(`checkout:${user.id}`)
    const body = await readJson<{ packageId: string; locale: string }>(c)
    const pack = findPackage(body.packageId ?? '') ?? sellingPlans.find(p => p.id === body.packageId)
    if (!pack) throw new ApiError(400, 'invalid_package')
    if (findPlan(pack.id) && await deps.subscriptions.live(user.id, nowIso())) throw new ApiError(409, 'subscription_exists')
    const locale = isLocale(body.locale) ? body.locale : 'en'
    if (isLocale(body.locale) && body.locale !== user.locale) await deps.checkout.rememberLocale(user.id, body.locale)
    const provider = deps.providerFor(settings.paymentProvider)
    const id = createId('ord')
    const now = nowIso()
    const attr = requestAttribution(c, 'last', deps.trustedMetadata(c.req.raw))
    // pending失败时不能请求支付商，避免生成无法定位的外部收银台。
    await deps.checkout.createPending({ id, userId: user.id, provider: provider.id, packageId: pack.id,
      credits: pack.credits, amountCents: pack.priceCents, currency: pack.currency, source: attr.source,
      medium: attr.medium, campaign: attr.campaign, country: attr.country ?? user.country,
      device: attr.device, attribution: attr.json, now })
    const siteUrl = deps.siteUrl.replace(/\/$/, '')
    try {
      const result = await provider.createCheckout({
        order: { id, packageId: pack.id, credits: pack.credits, amountCents: pack.priceCents, currency: pack.currency },
        user: { id: user.id, email: user.email, name: user.name },
        successUrl: `${siteUrl}${localePath(locale, '/checkout/success')}?order=${id}`,
        cancelUrl: `${siteUrl}${localePath(locale, '/pricing')}`,
      })
      if (!await deps.checkout.saveSession({ orderId: id, userId: user.id, sessionId: result.sessionId, now: nowIso() })) {
        throw new ApiError(404, 'not_found')
      }
      return c.json({ orderId: id, url: result.url })
    } catch (error) {
      try { await deps.checkout.markFailed({ orderId: id, userId: user.id, now: nowIso() }) } catch (markError) {
        // 二次标记故障不能覆盖外部创建或session保存的原始异常；已付款不得改failed。
        console.error('Checkout failure marking failed', { orderId: id }, markError)
      }
      throw error
    }
  })
  return routes
}

// 保留现有Workers应用挂载接口。
