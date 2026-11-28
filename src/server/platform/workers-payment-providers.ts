import { getOrderProvider, getPaymentProvider, mockPaidKey, type PaymentConfiguration,
  type PaymentProviderDependencies } from '../payments'
import type { PaidEvent } from '../payments/types'

type WorkersPaymentConfiguration = PaymentConfiguration & { KV: Pick<KVNamespace, 'get' | 'put'> }

/** KV的JSON读取及一天有效期仅由Workers装配；能力构造不访问KV或外部网络。 */
export function createWorkersPaymentDependencies(env: WorkersPaymentConfiguration): PaymentProviderDependencies {
  return { configuration: env, mockPaidLookup: {
    get: id => env.KV.get<PaidEvent>(mockPaidKey(id), 'json'),
    save: (id, event) => env.KV.put(mockPaidKey(id), JSON.stringify(event), { expirationTtl: 86400 }),
  } }
}

/** 新订单沿运营渠道覆盖规则选择服务商。 */
export function getWorkersPaymentProvider(env: WorkersPaymentConfiguration, override?: string) {
  return getPaymentProvider(createWorkersPaymentDependencies(env), override)
}

/** 旧订单仍按持久服务商定位，生产环境拒绝mock。 */
export function getWorkersOrderProvider(env: WorkersPaymentConfiguration, id: string) {
  return getOrderProvider(createWorkersPaymentDependencies(env), id)
}
