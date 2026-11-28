import { Pool } from 'pg'
import { createNativePayment } from '../../src/server/platform/native-payment'
import type { NotificationDependencies } from '../../src/server/notifications'
import { describe, expect, it, vi } from 'vitest'
import { expectedProductId, providerProducts } from '../../src/server/order-payment-helpers'

describe('支付商品配置按实际渠道读取', () => {
  it('原生应用装配不提前解析闲置配置；实际付款才检查所属渠道', async () => {
    const pool = new Pool()
    // 此用例仅检查装配与商品读取，不发送通知或连接数据库。
    const services = { payment: { configuration: { PAYMENT_PROVIDER: 'mock', DODO_PRODUCTS: '{broken', STRIPE_PRODUCTS: '{"starter":"price_old"}' } }, loadSettings: vi.fn() }
    try {
      const payment = createNativePayment(pool, services, {} as NotificationDependencies)
      expect(payment.expectedProductId('mock', 'starter')).toBeNull()
      expect(payment.expectedProductId('stripe', 'starter')).toBe('price_old')
      expect(() => payment.expectedProductId('dodo', 'starter')).toThrow('DODO_PRODUCTS')
    } finally { await pool.end() }
  })

  it('未使用渠道损坏不阻断当前渠道，也仍能读取旧订单渠道', () => {
    const configuration = { STRIPE_PRODUCTS: '{"starter":"price_old"}', DODO_PRODUCTS: '{broken', WAFFO_PRODUCTS: '{"starter":"waffo_new"}' }
    expect(expectedProductId(configuration, 'waffo', 'starter')).toBe('waffo_new')
    expect(expectedProductId(configuration, 'stripe', 'starter')).toBe('price_old')
    expect(expectedProductId(configuration, 'mock', 'starter')).toBeNull()
    expect(() => expectedProductId(configuration, 'dodo', 'starter')).toThrow('DODO_PRODUCTS')
  })

  it.each(['{broken', '[]', '{"starter":1}'])('实际渠道损坏明确报告键名并保留原因：%s', value => {
    try {
      providerProducts({ STRIPE_PRODUCTS: value }, 'stripe')
      expect.fail('损坏商品映射不能伪装成空配置')
    } catch (error) {
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toBe('Invalid payment product configuration: STRIPE_PRODUCTS')
      expect((error as Error).cause).toBeInstanceOf(Error)
    }
  })

  it('同一配置复用解析结果；配置值更新后重新校验，不缓存失败', () => {
    const configuration = { STRIPE_PRODUCTS: '{"starter":"price_old"}' }
    const parse = vi.spyOn(JSON, 'parse')
    try {
      expect(providerProducts(configuration, 'stripe')).toBe(providerProducts(configuration, 'stripe'))
      expect(parse).toHaveBeenCalledTimes(1)
      configuration.STRIPE_PRODUCTS = '{broken'
      expect(() => providerProducts(configuration, 'stripe')).toThrow('STRIPE_PRODUCTS')
      configuration.STRIPE_PRODUCTS = '{"starter":"price_new"}'
      expect(expectedProductId(configuration, 'stripe', 'starter')).toBe('price_new')
    } finally { parse.mockRestore() }
  })
})
