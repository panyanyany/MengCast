import type { Pool } from 'pg'
import type { AdminRouteDependencies } from '../admin'
import type { HttpStorageCapability } from './storage'
import { serveStoredObject } from '../media'
import { createPostgresAdminUserQueryStore } from './database/admin-user-query-store'
import { createPostgresAdminOrderQueryStore } from './database/admin-order-query-store'
import { createPostgresAdminReportQueryStore, createPostgresAdminOrderExportQueryStore } from './database/admin-report-query-store'
import { createPostgresAdminReferralQueryStore } from './database/admin-referral-query-store'
import { createPostgresAdminGenerationQueryStore } from './database/admin-generation-query-store'
import { createPostgresAdminTakedownQueryStore } from './database/admin-takedown-query-store'
import { createPostgresAdminOperationsStore, createPostgresAdminMessageStateStore } from './database/admin-operations-store'

/** 明确拥有的查询及留言动作整组提供；危险动作留给完整后台装配，不用Partial假装就绪。 */
export type NativeAdminQueryDependencies = Pick<AdminRouteDependencies, 'reports' | 'referrals' | 'operations'> & {
  users: Pick<AdminRouteDependencies['users'], 'query'>
  orders: Pick<AdminRouteDependencies['orders'], 'query'>
  generations: Pick<AdminRouteDependencies['generations'], 'query'>
  takedowns: Pick<AdminRouteDependencies['takedowns'], 'query'>
}

/** 资源由宿主持有；沿原路由投影、分页与媒体HTTP政策，不复制查询业务。 */
export function createNativeAdminQueries(resources: { pool: Pool; storage: Pick<HttpStorageCapability, 'getHttp'> }): NativeAdminQueryDependencies {
  const { pool, storage } = resources
  return { users: { query: createPostgresAdminUserQueryStore(pool) }, orders: { query: createPostgresAdminOrderQueryStore(pool) },
    reports: { reports: createPostgresAdminReportQueryStore(pool), orders: createPostgresAdminOrderExportQueryStore(pool) },
    referrals: { store: createPostgresAdminReferralQueryStore(pool) },
    generations: { query: { store: createPostgresAdminGenerationQueryStore(pool),
      serveObject: (key, request, options) => serveStoredObject(storage, key, request, options) } },
    takedowns: { query: { store: createPostgresAdminTakedownQueryStore(pool) } },
    operations: { read: createPostgresAdminOperationsStore(pool), state: createPostgresAdminMessageStateStore(pool) } }
}
