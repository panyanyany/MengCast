import type { Pool } from 'pg'
import type { NotificationDependencies } from '../notifications'
import type { TakedownResolutionDependencies } from '../takedown-resolution'
import type { TakedownResolutionEffectsDependencies } from '../takedown-resolution-effects'
import type { StorageCapability } from './contracts'
import { createPostgresMediaCleanupReportStore } from './database/postgres-media-cleanup-report-store'
import { createPostgresMediaCleanupQueryStore } from './database/media-cleanup-query-store'
import { createPostgresMediaCleanupCaptureStore } from './database/postgres-media-cleanup-capture-store'
import { createPostgresCleanupRefundIdentityStore } from './database/cleanup-refund-identity-store'
import { createPostgresGenerationFailureStore } from './database/postgres-generation-failure-store'
import { createPostgresMediaCleanupFinishStore } from './database/postgres-media-cleanup-finish-store'
import { createPostgresAdminAuditStore } from './database/admin-audit-store'

export interface PostgresTakedownResolutionInput {
  database: Pool
  objects: Pick<StorageCapability, 'get' | 'delete'>
  notifications: NotificationDependencies
}

/** 只组合完整PG原生能力；对象与通知原值委派，退款和历史证明共用同一实例。 */
export function createPostgresTakedownResolutionDependencies(input: PostgresTakedownResolutionInput): {
  resolution: TakedownResolutionDependencies
  effects: TakedownResolutionEffectsDependencies
} {
  const failure = createPostgresGenerationFailureStore(input.database)
  return {
    resolution: {
      claims: createPostgresMediaCleanupReportStore(input.database),
      query: createPostgresMediaCleanupQueryStore(input.database),
      capture: createPostgresMediaCleanupCaptureStore(input.database),
      refund: { identity: createPostgresCleanupRefundIdentityStore(input.database), failure, history: failure },
      finish: createPostgresMediaCleanupFinishStore(input.database), objects: input.objects,
    },
    effects: { audit: createPostgresAdminAuditStore(input.database), notifications: input.notifications },
  }
}
