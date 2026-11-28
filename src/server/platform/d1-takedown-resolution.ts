import type { NotificationDependencies } from '../notifications'
import type { TakedownResolutionDependencies } from '../takedown-resolution'
import type { TakedownResolutionEffectsDependencies } from '../takedown-resolution-effects'
import type { StorageCapability } from './contracts'
import { createD1MediaCleanupReportStore } from './database/d1-media-cleanup-report-store'
import { createD1MediaCleanupQueryStore } from './database/media-cleanup-query-store'
import { createD1MediaCleanupCaptureStore } from './database/d1-media-cleanup-capture-store'
import { createD1CleanupRefundIdentityStore } from './database/cleanup-refund-identity-store'
import { createD1GenerationFailureStore } from './database/d1-generation-failure-store'
import { createD1MediaCleanupFinishStore } from './database/d1-media-cleanup-finish-store'
import { createD1AdminAuditStore } from './database/admin-audit-store'

export interface D1TakedownResolutionInput {
  database: D1Database
  objects: Pick<StorageCapability, 'get' | 'delete'>
  notifications: NotificationDependencies
}

/** 只组合完整D1原生能力；对象与通知原值委派，退款和历史证明共用同一实例。 */
export function createD1TakedownResolutionDependencies(input: D1TakedownResolutionInput): {
  resolution: TakedownResolutionDependencies
  effects: TakedownResolutionEffectsDependencies
} {
  const failure = createD1GenerationFailureStore(input.database)
  return {
    resolution: {
      claims: createD1MediaCleanupReportStore(input.database),
      query: createD1MediaCleanupQueryStore(input.database),
      capture: createD1MediaCleanupCaptureStore(input.database),
      refund: { identity: createD1CleanupRefundIdentityStore(input.database), failure, history: failure },
      finish: createD1MediaCleanupFinishStore(input.database), objects: input.objects,
    },
    effects: { audit: createD1AdminAuditStore(input.database), notifications: input.notifications },
  }
}
