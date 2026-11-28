import type { Pool } from 'pg'
import { recoverStaleJobs } from '../job-recovery'
import { failGeneration } from '../generation-failure'
import { notifyGenerationFinished } from '../notifications'
import { grantDueSubscriptions } from '../subscriptions'
import { reconcilePendingOrders } from '../reconcile'
import { getOrderProvider } from '../payments'
import { runTakedownRecovery } from '../takedown-recovery'
import type { QueueCapability } from './contracts'
import type { ApiRedis } from './redis-api'
import type { createNativeServices } from './native-services'
import type { PostgresDumpConnection } from './postgres-dump'
import { createNativePayment } from './native-payment'
import { createPostgresMediaMaintenance } from './postgres-media-maintenance'
import { createPostgresOperationalMaintenance, type PostgresOperationalConfiguration } from './postgres-operational-maintenance'
import { runDailyPostgresBackup, type PostgresDailyBackupDependencies } from './postgres-daily-backup'
import { createPostgresTakedownResolutionDependencies } from './postgres-takedown-resolution'
import { createPostgresJobRecoveryStore } from './database/postgres-job-recovery-store'
import { createPostgresMaintenanceStore } from './database/postgres-maintenance-store'
import { createPostgresGenerationFailureStore } from './database/postgres-generation-failure-store'
import { createPostgresTakedownRecoveryStore } from './database/postgres-takedown-recovery-store'
import { createPaymentStore } from './database/payment-store'
import { createPostgresReconcileStore } from './database/reconcile-store'

/** 组合完整一轮维护；不监听、不设timer、不创建consumer，资源全由宿主持有。 */
export function createPostgresScheduledMaintenance(resources: {
  pool: Pool; redis: ApiRedis; storage: PostgresDailyBackupDependencies['storage']; queue: QueueCapability
}, services: ReturnType<typeof createNativeServices>, configuration: PostgresOperationalConfiguration & {
  project: string; dump: { connection: PostgresDumpConnection; schema: string }
}) {
  const { pool,redis,storage,queue } = resources
  const ops = createPostgresOperationalMaintenance(pool,redis,configuration.project,configuration)
  const media = createPostgresMediaMaintenance(pool,storage), maintenance = createPostgresMaintenanceStore(pool)
  const failure = { store: createPostgresGenerationFailureStore(pool),
    notifyFinished: (id: string) => notifyGenerationFinished(ops.notifications,id) }
  const recovery = createPostgresJobRecoveryStore(pool)
  const grants = { store: createPaymentStore({ backend: 'postgres',pool }) }
  const reconcile = { store: createPostgresReconcileStore(pool),providerFor: (id: string) => getOrderProvider(services.payment,id),
    payment: createNativePayment(pool,services,ops.notifications) }
  const takedown = { store: createPostgresTakedownRecoveryStore(pool),
    ...createPostgresTakedownResolutionDependencies({ database: pool,objects: storage,notifications: ops.notifications }) }
  return { async run(now: number) {
    const iso = new Date(now).toISOString()
    /** 原主链串行；恢复失败不越过清理、补月与对账偷偷继续。 */
    async function primary() {
      await recoverStaleJobs({ store: recovery,enqueue: message => queue.enqueue(message),
        fail: (id,code,message) => failGeneration(failure,id,code,message),
        reportUnknown: (generationId,provider) => console.error('provider submission outcome unknown',{ generationId,provider }) },now)
      await maintenance.cleanup(iso)
      await grantDueSubscriptions(grants,{ now })
      await reconcilePendingOrders(reconcile,{ now })
    }
    // 与默认Workers七个waitUntil责任对应；一条失败不阻断其它分支持久推进。
    const results = await Promise.allSettled([primary(),media.collectGarbage(),media.sweepMedia({ now }),
      ops.runNotifications(),ops.healthCheck({ now }),
      runDailyPostgresBackup({ pool,storage,redis,project: configuration.project,health: ops.health,...configuration.dump },new Date(now)),
      runTakedownRecovery(takedown,{ now: iso })])
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason)
    if (errors.length === 1) throw errors[0]
    if (errors.length) throw new AggregateError(errors,'PostgreSQL scheduled maintenance failed')
  } }
}
