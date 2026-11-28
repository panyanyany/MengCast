import type { PaidEvent, PaymentProviderId } from './payments/types'
import type { OrderRow } from './domain/rows'
import { parseJsonRecord } from './util'

// 入账前核对 paid 事件和订单，返回不一致的原因，null 表示通过。只拦“买错商品”和“少付”：
// - 含税定价时实收 = 标价，不含税定价时实收 = 标价 + 税，所以同币种下实收（含税）不应低于标价；
// - 币种不同（Dodo Adaptive Currency 按买家本地货币收款）或用了折扣码时金额没法比，只核对商品
export function checkPaidEvent(
  order: Pick<OrderRow, 'package_id' | 'amount_cents' | 'currency'>,
  event: PaidEvent,
  expectedProductId: string | null,
): string | null {
  if (event.productId && expectedProductId && event.productId !== expectedProductId) {
    return `product ${event.productId} is not ${expectedProductId} (${order.package_id})`
  }
  if (event.packageId && event.packageId !== order.package_id) return `package ${event.packageId} is not ${order.package_id}`
  if (event.discounted || event.paidAmountCents === null || !event.paidCurrency) return null
  if (event.paidCurrency.toUpperCase() !== order.currency.toUpperCase()) return null
  if (event.paidAmountCents < order.amount_cents) {
    return `paid ${event.paidAmountCents} < price ${order.amount_cents} ${order.currency}`
  }
  return null
}

/** 商品映射是普通配置，不携带平台绑定或数据库连接。 */
export interface PaymentProductConfiguration { DODO_PRODUCTS?: string; WAFFO_PRODUCTS?: string; STRIPE_PRODUCTS?: string }

// 只缓存同一配置对象和原始值的成功解析；切换渠道仍可读取历史订单配置。
const productCache = new WeakMap<PaymentProductConfiguration, Map<string, { raw: string | undefined; products: Readonly<Record<string, string>> }>>()

/** 按实际支付渠道校验；错误示范：启动时解析全部渠道，会让闲置配置拖垮整个应用。 */
export function providerProducts(configuration: PaymentProductConfiguration, provider: PaymentProviderId): Readonly<Record<string, string>> {
  if (provider === 'mock') return {}
  const key = provider === 'dodo' ? 'DODO_PRODUCTS' : provider === 'waffo' ? 'WAFFO_PRODUCTS' : 'STRIPE_PRODUCTS'
  const raw = configuration[key]
  const cache = productCache.get(configuration) ?? new Map()
  const cached = cache.get(key)
  if (cached && cached.raw === raw) return cached.products
  let products: Readonly<Record<string, string>>
  try { products = Object.freeze(parseJsonRecord(raw)) } catch (cause) {
    throw new Error(`Invalid payment product configuration: ${key}`, { cause })
  }
  cache.set(key, { raw, products })
  productCache.set(configuration, cache)
  return products
}

// 按本地套餐查找支付商商品，未配置时保留原有的可选商品核对。
export function expectedProductId(configuration: PaymentProductConfiguration, provider: PaymentProviderId, packageId: string) {
  return providerProducts(configuration, provider)[packageId] ?? null
}
