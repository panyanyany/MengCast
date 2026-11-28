import { createWorkersPaymentDependencies, getWorkersOrderProvider } from '../../src/server/platform/workers-payment-providers'
import { expect, it, vi } from 'vitest'
import { activePaymentProviderId, createMockPaidLookup, getOrderProvider, getPaymentProvider,
  type PaymentProviderDependencies } from '../../src/server/payments'
import type { CheckoutInput, PaidEvent, SubscriptionRef } from '../../src/server/payments/types'
import { kvShim } from './d1-sqlite'

const event: PaidEvent = { kind: 'paid', eventId: 'event', eventType: 'mock.paid', orderId: 'order',
  providerOrderId: 'session', providerPaymentId: 'payment', paidAmount: '1', paidCurrency: 'USD', paidAmountCents: 100 }
const input: CheckoutInput = { order: { id: 'order &中文', packageId: 'starter', credits: 10, amountCents: 100, currency: 'USD' },
  user: { id: 'owner', email: 'owner@example.test', name: null }, successUrl: 'https://site.example/checkout/success?old=1', cancelUrl: 'https://site.example/cancel' }
const subscription: SubscriptionRef = { providerSubscriptionId: 'sub', providerCustomerId: null, user: { id: 'owner', email: 'owner@example.test' } }
/** 普通配置选择不外发，拒绝mock也不能读取lookup能力。 */
it('原生普通配置与override选实际provider，production/staging拒绝mock且无KV依赖', () => {
  const deps: PaymentProviderDependencies = { configuration: { APP_ENV: 'development', PAYMENT_PROVIDER: 'mock' },
    mockPaidLookup: { get() { throw new Error('Unexpected lookup') }, save() { throw new Error('Unexpected save') } } }
  for (const id of ['stripe', 'dodo', 'waffo']) {
    expect(activePaymentProviderId(deps.configuration, id)).toBe(id)
    expect(getPaymentProvider(deps, id).id).toBe(id)
    expect(getOrderProvider(deps, id)?.id).toBe(id)
  }
  expect(getOrderProvider(deps, 'unknown')).toBeNull()
  expect(() => activePaymentProviderId({ PAYMENT_PROVIDER: 'unknown' })).toThrowError(expect.objectContaining({ code: 'payment_not_configured' }))
  for (const APP_ENV of ['production', 'staging']) {
    const blocked = { ...deps, configuration: { APP_ENV, PAYMENT_PROVIDER: 'mock' } }
    Object.defineProperty(blocked, 'mockPaidLookup', { get() { throw new Error('Production touched mock lookup') } })
    expect(() => getPaymentProvider(blocked)).toThrowError(expect.objectContaining({ code: 'payment_not_configured' }))
    expect(getOrderProvider(blocked, 'mock')).toBeNull()
    expect(getPaymentProvider(blocked, 'stripe').id).toBe('stripe')
  }
})
it('mock checkout保语言前缀/相对URL和session，portal保原相对path及取消恢复行为', async () => {
  const provider = getPaymentProvider({ configuration: { APP_ENV: 'development', PAYMENT_PROVIDER: 'mock' },
    mockPaidLookup: { get: async () => null, save: async () => {} } })
  for (const locale of ['', '/zh']) expect(await provider.createCheckout({ ...input,
    successUrl: `https://other-site.example${locale}/checkout/success?old=1` })).toEqual({
      url: `${locale}/checkout/mock?order=order+%26%E4%B8%AD%E6%96%87`, sessionId: 'mock_order &中文',
    })
  expect(await provider.portalUrl!(subscription, 'https://other-site.example/zh/dashboard/billing?ignored=1#old')).toBe('/zh/dashboard/billing#mock-portal')
  await expect(provider.cancelSubscription!(subscription)).resolves.toBeUndefined()
  await expect(provider.resumeSubscription!(subscription)).resolves.toBeUndefined()
})
it('Workers适配保持JSON读取与原mock查单行为', async () => {
  const KV = kvShim(), provider = getWorkersOrderProvider({ APP_ENV: 'development', KV: KV as unknown as KVNamespace }, 'mock')!
  const order = { id: 'order', packageId: 'starter', providerSessionId: 'session' }
  expect(await provider.fetchPaidEvent!(order)).toBeNull()
  await KV.put('mock_paid:order', JSON.stringify(event))
  expect(await provider.fetchPaidEvent!(order)).toEqual({ event, raw: event })
})
it('lookup缺失、坏JSON与能力读写错误分开，错误对象与stack原样传播', async () => {
  const failure = new Error('Actual cache failure'), stack = failure.stack
  const broken = createMockPaidLookup({ get: async () => { throw failure }, put: async () => { throw failure } })
  await expect(broken.get('order')).rejects.toBe(failure)
  await expect(broken.save('order', event)).rejects.toBe(failure)
  expect(failure.stack).toBe(stack)
  expect(await createMockPaidLookup({ get: async () => null, put: async () => {} }).get('order')).toBeNull()
  await expect(createMockPaidLookup({ get: async () => ' {broken', put: async () => {} }).get('order')).rejects.toBeInstanceOf(SyntaxError)
  for (const raw of ['null', 'false', '0', '"text"', '[]', '{}', '{"kind":"failed"}']) {
    await expect(createMockPaidLookup({ get: async () => raw, put: async () => {} }).get('order')).rejects.toThrow('Invalid mock paid lookup')
  }
})

it('Workers能力保KV存取协议和一天TTL，生产mock不触碰KV', async () => {
  const KV = kvShim(), configuration = { APP_ENV: 'development', KV: KV as unknown as KVNamespace }
  const put = vi.spyOn(KV, 'put'), get = vi.spyOn(KV, 'get')
  const deps = createWorkersPaymentDependencies(configuration)
  await deps.mockPaidLookup.save('order', event)
  expect(await deps.mockPaidLookup.get('order')).toEqual(event)
  expect(put).toHaveBeenCalledWith('mock_paid:order', JSON.stringify(event), { expirationTtl: 86400 })
  expect(get).toHaveBeenCalledWith('mock_paid:order', 'json')
  for (const APP_ENV of ['production', 'staging']) {
    const blocked = { APP_ENV, PAYMENT_PROVIDER: 'mock', get KV(): KVNamespace { throw new Error('Forbidden KV access') } }
    expect(getWorkersOrderProvider(blocked, 'mock')).toBeNull()
    expect(() => getPaymentProvider(createWorkersPaymentDependencies(blocked))).toThrowError(expect.objectContaining({ code: 'payment_not_configured' }))
  }
})
