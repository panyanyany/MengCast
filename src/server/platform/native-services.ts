import { getSettings } from '../settings'
import { createPostgresSettingsStore } from './database/settings-store'
import type { PostgresConnection } from './database/postgres'
import { createRedisCache } from './redis-cache'
import type { ApiRedis } from './redis-api'
import { createMockPaidLookup, getPaymentProvider, type PaymentConfiguration } from '../payments'

/** 只装配已由宿主持有的资源；工厂不连接、不关闭、不启动后台任务。 */
export function createNativeServices(resources: { database: PostgresConnection; redis: ApiRedis }, configuration: {
  project: string
  payment: PaymentConfiguration
}) {
  const cache = createRedisCache(resources.redis, configuration.project)
  const settings = { store: createPostgresSettingsStore(resources.database), cache }
  const payment = { configuration: configuration.payment, mockPaidLookup: createMockPaidLookup(cache) }
  return { cache, settings, payment,
    loadSettings: () => getSettings(settings),
    providerFor: (override: string) => getPaymentProvider(payment, override),
  }
}
