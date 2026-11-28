import { createWorkersReconcileDependencies } from './workers-reconcile'
import { runHealthCheck } from './workers-alerts'
import { backupDatabase } from '../backup'
import { expireStatements } from '../credits'
import type { DevMaintenanceDependencies } from '../dev-maintenance-dependencies'
import { handleDeadLetter, handleVideoJob } from '../jobs'
import { runTakedownReminders } from './workers-notifications'
import { reconcilePendingOrders } from '../reconcile'
import { sweepExpiredMedia } from './workers-retention'
import { grantDueSubscriptions } from './workers-subscriptions'
import { ApiError } from '../util'
import { createD1BillingQueryStore } from './database/billing-query-store'
import { createD1DevEmailQueryStore } from './database/dev-email-query-store'

/** 仅默认Workers装配旧真实操作；原生宿主不得借用这层作为D1兼容器。 */
export function createCloudflareDevMaintenance(env: Env): DevMaintenanceDependencies {
  return {
    billing: createD1BillingQueryStore(env.DB),
    emails: createD1DevEmailQueryStore(env.DB),
    grantSubscriptions: options => grantDueSubscriptions(env, options),
    sweepMedia: options => sweepExpiredMedia(env, options),
    async expireCredits(userId, now) { await env.DB.batch(expireStatements(env.DB, now, userId)) },
    remindTakedown: options => runTakedownReminders(env, options),
    async failOwnedGeneration(userId, generationId) {
      const owned = await env.DB.prepare('SELECT id FROM generations WHERE id = ? AND user_id = ?').bind(generationId, userId).first()
      if (!owned) throw new ApiError(404, 'not_found')
      return handleDeadLetter(env, { kind: 'poll', generationId })
    },
    async finishOwnedMock(userId, generationId, polls) {
      const updated = await env.DB.prepare(
        `UPDATE generations SET provider_meta = json_set(provider_meta, '$.mockOutcome', NULL, '$.readyAt', 0)
         WHERE id = ? AND user_id = ? AND provider = 'mock' AND provider_meta IS NOT NULL`,
      ).bind(generationId, userId).run()
      if (!updated.meta.changes) throw new ApiError(404, 'not_found')
      await Promise.all(Array.from({ length: polls }, () => handleVideoJob(env, { kind: 'poll', generationId })))
    },
    reconcile: options => reconcilePendingOrders(createWorkersReconcileDependencies(env), options),
    health: options => runHealthCheck(env, options),
    backup: () => backupDatabase(env),
  }
}
