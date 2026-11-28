import type { MediaCleanupOperationRow, MediaCleanupReportClaimCommand } from '../../src/server/media-cleanup-store'
import { createD1TakedownRecoveryStore } from '../../src/server/platform/database/d1-takedown-recovery-store'
import { createPostgresTakedownRecoveryStore } from '../../src/server/platform/database/postgres-takedown-recovery-store'
import type { BusinessBackend } from './business-harness'
import { setupTakedownResolutionEffectsFixture } from './takedown-resolution-effects-fixture'
import { recoveryNow, recoveryEligibleBefore, recoveryStoreSnapshot, observeRecoveryCall } from './takedown-recovery-store-fixture'

export { recoveryNow, recoveryEligibleBefore, observeRecoveryCall }

/** 同物理库批次复用真实决议、退款、对象及通知；不实现未来runner。 */
export async function setupTakedownRecoveryFixture(
  backend: BusinessBackend,
  options: { rejectCount?: number; reserveRemove?: boolean } = {},
) {
  const base = await setupTakedownResolutionEffectsFixture(backend)
  const { h } = base
  const p = (index: number) => h.d1 ? '?' : `$${index}`
  try {
    // 原prepare隔离计划保持全部业务字段，只推进合法attempt排除本轮候选。
    await h.database.execute(`UPDATE media_cleanup_operations SET last_attempt_at=${p(1)} WHERE id=${p(2)}`,
      [recoveryNow, base.defaultOperation.id])
    const store = h.d1 ? createD1TakedownRecoveryStore(h.d1) : createPostgresTakedownRecoveryStore(h.pool!)
    const operations: MediaCleanupOperationRow[] = []
    /** 真实reserve返回冻结行，业务拒绝立即暴露为夹具构造失败。 */
    async function reservePlan(overrides: Partial<MediaCleanupReportClaimCommand> = {}) {
      const result = await base.reserve({ now: recoveryNow, ...overrides })
      if (result.kind !== 'reserved' && result.kind !== 'existing') {
        throw new Error(`Recovery fixture reserve failed: ${result.kind}`)
      }
      operations.push(result.operation)
      return result.operation
    }
    /** 每条reject有独立原生报告；NULL来源不借用remove的冻结目标。 */
    async function addReject(reportId: string) {
      await base.addReport(reportId, null)
      return reservePlan({ reportId, action: 'reject', generationId: null,
        adminId: 'frozen-recovery-admin', note: `冻结说明:${reportId}` })
    }
    if (options.reserveRemove !== false) await reservePlan()
    for (let index = 0; index < (options.rejectCount ?? 2); index++) {
      await addReject(`recovery-reject-${String(index).padStart(3, '0')}`)
    }
    return {
      ...base, store, operations,
      runnerDependencies: { store, resolution: base.dependencies, effects: base.deps },
      now: recoveryNow, eligibleBefore: recoveryEligibleBefore,
      before: await recoveryStoreSnapshot(h),
      snapshot: () => recoveryStoreSnapshot(h),
      reservePlan, addReject,
      /** 命令只从已知冻结行构造；不查询当前报告、来源或管理员改写身份。 */
      commandFor(operation: MediaCleanupOperationRow, now = recoveryNow): MediaCleanupReportClaimCommand {
        if (operation.report_id === null || operation.admin_id === null || operation.action === null) {
          throw new Error(`Recovery fixture command missing identity: ${operation.id}`)
        }
        return { reportId: operation.report_id, action: operation.action,
          generationId: operation.source_id, adminId: operation.admin_id,
          note: operation.resolution_note, now }
      },
      /** 只构造显式异常持久历史，不能宣称原生writer会写出损坏身份。 */
      async damageIdentity(operationId: string, field: 'report_id' | 'admin_id' | 'action') {
        await h.database.execute(`UPDATE media_cleanup_operations SET ${field}=NULL WHERE id=${p(1)}`, [operationId])
      },
    }
  } catch (error) {
    await h.close()
    throw error
  }
}
