import { ApiError, isProduction } from '../util'
import { createDodoProvider, type DodoConfiguration } from './dodo'
import { createStripeProvider, type StripeConfiguration } from './stripe'
import type { PaidEvent, PaymentProvider, PaymentProviderId } from './types'
import { createWaffoProvider, type WaffoConfiguration } from './waffo'
import type { CacheCapability } from '../platform/contracts'

/** 原生启动配置仅是数据，沿三家provider既有字段，不携带平台绑定。 */
export interface PaymentConfiguration extends StripeConfiguration, DodoConfiguration, WaffoConfiguration {
  APP_ENV?: string
  PAYMENT_PROVIDER?: string
}
export interface MockPaidLookup {
  get(orderId: string): Promise<PaidEvent | null>
  save(orderId: string, event: PaidEvent): Promise<void>
}
export interface PaymentProviderDependencies {
  configuration: PaymentConfiguration
  mockPaidLookup: MockPaidLookup
}
/** 原始JSON或Redis错误直接抛出；只有不存在的key是miss。 */
export function createMockPaidLookup(cache: Pick<CacheCapability, 'get' | 'put'>): MockPaidLookup {
  return {
    async get(id) {
      const value = await cache.get(mockPaidKey(id))
      if (value === null) return null
      const event: unknown = JSON.parse(value)
      if (!event || typeof event !== 'object' || Array.isArray(event) || !('kind' in event) || event.kind !== 'paid') {
        throw new Error('Invalid mock paid lookup')
      }
      return event as PaidEvent
    },
    save: (id, event) => cache.put(mockPaidKey(id), JSON.stringify(event), 86400),
  }
}

// mock：本地与 e2e 用，跳转到站内 /checkout/mock 页面模拟付款（生产环境禁止）
// 与 successUrl 保持同一语言前缀（/zh/checkout/success → /zh/checkout/mock）
function createMockProvider(lookup: MockPaidLookup): PaymentProvider {
  return {
    id: 'mock',
    async createCheckout(input) {
      const url = new URL(input.successUrl)
      url.pathname = url.pathname.replace(/\/checkout\/success$/, '/checkout/mock')
      url.search = ''
      url.searchParams.set('order', input.order.id)
      return { url: `${url.pathname}${url.search}`, sessionId: `mock_${input.order.id}` }
    },
    // “支付商那边已付款”的状态由 /api/mock-payments/complete（deliver: false）写入 KV，模拟 webhook 丢失
    async fetchPaidEvent(order) {
      const event = await lookup.get(order.id)
      return event ? { event, raw: event } : null
    },
    // 订阅：取消、恢复直接成功（状态变化由 /api/mock-payments/subscription 模拟 webhook），门户回到账单页
    async cancelSubscription() {},
    async resumeSubscription() {},
    // 和 createCheckout 一样只返回 path：本地 SITE_URL 的端口不一定是 dev server 的端口
    async portalUrl(_subscription, returnUrl) {
      return `${new URL(returnUrl).pathname}#mock-portal`
    },
  }
}

export function mockPaidKey(orderId: string) {
  return `mock_paid:${orderId}`
}

// 后台运营设置“收款渠道”（settings.paymentProvider）非空时覆盖 PAYMENT_PROVIDER，只影响新订单
export function activePaymentProviderId(env: PaymentConfiguration, override?: string): PaymentProviderId {
  const id = (override || env.PAYMENT_PROVIDER) as PaymentProviderId
  if (id === 'waffo' || id === 'dodo' || id === 'stripe') return id
  if (id === 'mock' && !isProduction(env)) return 'mock'
  throw new ApiError(503, 'payment_not_configured', `Unsupported PAYMENT_PROVIDER: ${id}`)
}

// 退款、查单按订单所属支付商走（切换 PAYMENT_PROVIDER 后，旧订单仍找原支付商）；生产环境不认 mock 订单
export function getOrderProvider(source: PaymentProviderDependencies, id: string): PaymentProvider | null {
  const env = source.configuration
  if (id === 'waffo') return createWaffoProvider(env)
  if (id === 'dodo') return createDodoProvider(env)
  if (id === 'stripe') return createStripeProvider(env)
  if (id === 'mock' && !isProduction(env)) return createMockProvider(source.mockPaidLookup)
  return null
}

export function getPaymentProvider(source: PaymentProviderDependencies, override?: string): PaymentProvider {
  const env = source.configuration
  const id = activePaymentProviderId(env, override)
  if (id === 'waffo') return createWaffoProvider(env)
  if (id === 'dodo') return createDodoProvider(env)
  if (id === 'stripe') return createStripeProvider(env)
  return createMockProvider(source.mockPaidLookup)
}

