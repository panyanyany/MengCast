import type { Pool } from 'pg'
import type { AdminRouteDependencies } from '../admin'
import type { NotificationDependencies } from '../notifications'
import { notifyGenerationFinished, notifyOrderPaid } from '../notifications'
import { getOrderProvider } from '../payments'
import { createNativePayment } from './native-payment'
import type { createNativeServices } from './native-services'
import { createPostgresAdminAdjustmentStore, createPostgresAdminMarkPaidStore } from './database/postgres-admin-credit-store'
import { createPostgresAdminUserMutationStore } from './database/postgres-admin-user-mutation-store'
import { createPostgresAdminOrderQueryStore } from './database/admin-order-query-store'
import { createPostgresAdminAuditStore } from './database/admin-audit-store'
import { createPostgresRefundStore } from './database/postgres-refund-store'
import { createPostgresReconcileStore } from './database/reconcile-store'
import { createPostgresGenerationFailureStore } from './database/postgres-generation-failure-store'

/** 财务动作只装完整原生能力，HTTP与原子事务规则由既有领域实现持有。 */
export function createNativeAdminActions(pool: Pool, services: ReturnType<typeof createNativeServices>, notifications: NotificationDependencies): {
  users: AdminRouteDependencies['users']['mutation']
  orders: Pick<AdminRouteDependencies['orders'], 'actions' | 'refunds'>
  generations: AdminRouteDependencies['generations']['actions']
} {
  const orders = createPostgresAdminOrderQueryStore(pool), audit = createPostgresAdminAuditStore(pool)
  const providerFor = (id: string) => getOrderProvider(services.payment, id)
  return {
    users: { mutations: createPostgresAdminUserMutationStore(pool), adjustment: createPostgresAdminAdjustmentStore(pool) },
    orders: {
      actions: { orders, audit,
        markPaid: { store: createPostgresAdminMarkPaidStore(pool), notifyPaid: id => notifyOrderPaid(notifications, id) },
        reconcile: { store: createPostgresReconcileStore(pool), providerFor, payment: createNativePayment(pool, services, notifications) } },
      refunds: { orders, audit, refunds: createPostgresRefundStore(pool), providerFor },
    },
    generations: { audit, failure: { store: createPostgresGenerationFailureStore(pool), notifyFinished: id => notifyGenerationFinished(notifications, id) } },
  }
}
