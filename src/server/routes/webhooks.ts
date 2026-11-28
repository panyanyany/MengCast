import { Hono } from 'hono'

import type { HttpAppContext } from '../http-context'
import { resolveHttpDependencies, type HttpDependencies } from '../http-dependencies'

import { processPaymentEvent } from '../orders'

import { normalizeDodoEvent, verifyDodoWebhook } from '../payments/dodo'
import { expandStripeEvent, normalizeStripeEvent, verifyStripeWebhook } from '../payments/stripe'
import { WebhookVerificationError } from '../payments/types'
import { normalizeWaffoEvent, verifyWaffoWebhook, type WaffoEnvironment } from '../payments/waffo'

import { constantTimeEqual } from '../util'

/** 宿主提供协议配置与既有入账入口；路由仍负责真实验签，不接收未验证业务结果。 */
export interface WebhookRouteDependencies {
  fulfill: (provider: Parameters<typeof processPaymentEvent>[1], event: Parameters<typeof processPaymentEvent>[2],
    raw: Parameters<typeof processPaymentEvent>[3]) => ReturnType<typeof processPaymentEvent>
  waffoEnvironment: WaffoEnvironment
  dodoWebhookSecret: string | undefined
  stripeWebhookSecret: string | undefined
  stripeEnvironment: string | undefined
  stripeApi: { STRIPE_SECRET_KEY?: string }
  expectedJobToken(generationId: string): Promise<string>
  enqueuePoll(generationId: string): Promise<void>
}

/** 默认桥延迟读取 Workers 配置；原生宿主不需要 Env 或 D1 兼容对象。 */

// 支付回调统一走入账入口；视频回调仅唤醒轮询，不信任回调里的生成结果。
export function createWebhookRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<WebhookRouteDependencies, E>) {
  const webhookRoutes = new Hono<E>()
  

  webhookRoutes.post('/waffo', async (c) => {
    const deps = resolveHttpDependencies(provided, c)
    const raw = await c.req.text()
    const payload = await verifyWaffoWebhook(raw, c.req.header('x-waffo-signature'), deps.waffoEnvironment)
    const result = await deps.fulfill('waffo', normalizeWaffoEvent(payload), raw)
    return c.json({ received: true, ...result })
  })

  webhookRoutes.post('/dodo', async (c) => {
    const deps = resolveHttpDependencies(provided, c)
    const raw = await c.req.text()
    const payload = await verifyDodoWebhook(raw, c.req.raw.headers, deps.dodoWebhookSecret)
    const result = await deps.fulfill('dodo', normalizeDodoEvent(payload), raw)
    return c.json({ received: true, ...result })
  })

  // 付款类事件验签后用固定 API 版本重新取对象（取不到 Stripe 时返回 502，Stripe 会重试），不受 webhook 端点 API 版本影响
  webhookRoutes.post('/stripe', async (c) => {
    const deps = resolveHttpDependencies(provided, c)
    const raw = await c.req.text()
    const payload = await verifyStripeWebhook(raw, c.req.header('stripe-signature'), deps.stripeWebhookSecret, deps.stripeEnvironment)
    const result = await deps.fulfill('stripe', normalizeStripeEvent(await expandStripeEvent(deps.stripeApi, payload)), raw)
    return c.json({ received: true, ...result })
  })

  // 视频服务商完成回调（fal、yir、nanoapi）：只当作“立即轮询”的信号，真实结果由 jobs.ts 用 API key 拉取，
  // 所以只校验地址里的任务 token，不验 yir 的签名头；nanoapi 的回调不带签名，同样只靠地址里的 token
  for (const provider of ['fal', 'yir', 'nanoapi']) {
    webhookRoutes.post(`/${provider}`, async (c) => {
      const deps = resolveHttpDependencies(provided, c)
      const generationId = c.req.query('gen') ?? ''
      const token = c.req.query('token') ?? ''
      if (!generationId || !constantTimeEqual(token, await deps.expectedJobToken(generationId))) {
        throw new WebhookVerificationError(`invalid ${provider} job token`)
      }
      await deps.enqueuePoll(generationId)
      return c.json({ received: true })
    })
  }

  return webhookRoutes
}

