import type { PrepareOutput } from '../generations/output-processing'
import type { Pool } from 'pg'
import type { DevMaintenanceDependencies } from '../dev-maintenance-dependencies'
import { grantDueSubscriptions } from '../subscriptions'
import { reconcilePendingOrders } from '../reconcile'
import { failGeneration } from '../generation-failure'
import { notifyGenerationFinished } from '../notifications'
import { getOrderProvider } from '../payments'
import { ApiError } from '../util'
import type { QueueCapability, StorageCapability } from './contracts'
import type { ObjectListCapability } from './storage'
import type { ApiRedis } from './redis-api'
import type { PostgresDumpConnection } from './postgres-dump'
import type { createNativeServices } from './native-services'
import { createNativePayment } from './native-payment'
import { createPostgresOperationalMaintenance, type PostgresOperationalConfiguration } from './postgres-operational-maintenance'
import { createPostgresMediaMaintenance } from './postgres-media-maintenance'
import { createPostgresMockJobs } from './postgres-mock-jobs'
import { backupPostgres } from './postgres-backup'
import { createPaymentStore } from './database/payment-store'
import { createPostgresBillingQueryStore } from './database/billing-query-store'
import { createPostgresDevEmailQueryStore } from './database/dev-email-query-store'
import { createPostgresGenerationAccessStore } from './database/generation-access-store'
import { createPostgresGenerationFailureStore } from './database/postgres-generation-failure-store'
import { createPostgresReconcileStore } from './database/reconcile-store'
import { expirePostgresAccount } from './database/postgres-expiry'

/** 十动作均真实组装；可信本机门禁由原router逐Request执行，本工厂不伪造Env。 */
export function createPostgresDevMaintenance(resources: {
  pool: Pool; redis: ApiRedis; storage: StorageCapability & ObjectListCapability; queue: QueueCapability
}, services: ReturnType<typeof createNativeServices>, configuration: PostgresOperationalConfiguration & {
  prepareOutput?: PrepareOutput; project: string; dump: { connection: PostgresDumpConnection; schema: string }
}): DevMaintenanceDependencies {
  const { pool, redis, storage, queue } = resources
  const ops = createPostgresOperationalMaintenance(pool,redis,configuration.project,configuration)
  const media = createPostgresMediaMaintenance(pool,storage)
  const mock = createPostgresMockJobs({ pool,storage,queue,prepareOutput: configuration.prepareOutput,notifications: ops.notifications })
  const access = createPostgresGenerationAccessStore(pool)
  const failure = { store: createPostgresGenerationFailureStore(pool),
    notifyFinished: (id: string) => notifyGenerationFinished(ops.notifications,id) }
  const payment = createNativePayment(pool,services,ops.notifications)
  return {
    billing: createPostgresBillingQueryStore(pool), emails: createPostgresDevEmailQueryStore(pool),
    grantSubscriptions: options => grantDueSubscriptions({ store: createPaymentStore({ backend: 'postgres',pool }) },options),
    sweepMedia: media.sweepMedia,
    async expireCredits(userId,now) { await expirePostgresAccount(pool,userId,now) },
    remindTakedown: ops.remindTakedown,
    async failOwnedGeneration(userId,generationId) {
      if (!await access.findOwned(generationId,userId)) throw new ApiError(404,'not_found')
      // 对齐原开发入口poll死信语义；不改为submit分支或仅向队列发送消息。
      return failGeneration(failure,generationId,'dead_letter','Queue message (poll) exhausted its retries')
    },
    finishOwnedMock: mock.finishOwnedMock,
    reconcile: options => reconcilePendingOrders({ store: createPostgresReconcileStore(pool),
      providerFor: id => getOrderProvider(services.payment,id), payment },options),
    health: ops.healthCheck,
    // Dev要求立即导出并返回真实摘要；daily的预算/null协议不适用于手动动作。
    backup: () => backupPostgres({ pool,storage,...configuration.dump }),
  }
}
