import { prepareMediaCleanup } from './media-cleanup-prepare'
import { executeMediaCleanup } from './media-cleanup-executor'
import type { CleanupRefundDependencies } from './cleanup-refund'
import type { MediaCleanupCaptureStore, MediaCleanupFinishStore, MediaCleanupOperationRow,
  MediaCleanupQueryStore, MediaCleanupReportClaimCommand, MediaCleanupReportStore } from './media-cleanup-store'
import type { StorageCapability } from './platform/contracts'
import type { TakedownRow } from './domain/rows'

/** 决议只组合实际清理能力，不持有HTTP、平台环境或提交后通知。 */
export interface TakedownResolutionDependencies {
  claims: MediaCleanupReportStore
  query: MediaCleanupQueryStore
  capture: MediaCleanupCaptureStore
  refund: CleanupRefundDependencies
  finish: MediaCleanupFinishStore
  objects: Pick<StorageCapability, 'get' | 'delete'>
}
type Final = { operation: MediaCleanupOperationRow; report: TakedownRow | null }
export type TakedownResolutionResult =
  | { kind: 'invalid_action' | 'note_required' | 'not_found' | 'already_resolved' | 'generation_not_found' | 'conflict' }
  | (Final & { kind: 'existing' })
  | (Final & { kind: 'completed'; action: 'reject' })
  | (Final & { kind: 'completed'; action: 'remove'; generations: number; uploads: number; blocked: boolean;
    owners: { userId: string; videos: number }[] })

/** 输入先校验，再沿原生冻结计划执行；外部错误原样上抛，不假称跨资源回滚。 */
export async function resolveTakedown(deps: TakedownResolutionDependencies,
  command: MediaCleanupReportClaimCommand): Promise<TakedownResolutionResult> {
  if (command.action !== 'remove' && command.action !== 'reject') return { kind: 'invalid_action' }
  if (command.action === 'reject' && (command.note === null || command.note.trim() === '')) {
    return { kind: 'note_required' }
  }
  const claim = await deps.claims.reserveReport(command)
  if (claim.kind !== 'reserved' && claim.kind !== 'existing') return { kind: claim.kind }
  const operation = claim.operation
  if (operation.kind !== 'takedown' || operation.report_id !== command.reportId || operation.action !== command.action) {
    throw new Error('Takedown claim does not match the resolution command')
  }
  // existing可能仍reserved/prepared；不按当前举报或来源重新选择目标、操作者及说明。
  if (operation.action === 'remove') {
    await prepareMediaCleanup(deps, operation.id, command.now)
    const result = await executeMediaCleanup(deps, operation.id, command.now)
    return result.kind === 'existing' ? result : { ...result, action: 'remove' }
  }
  // reject不捕获或触碰对象；完成与重放均保留真实nullable报告，重放不附首次统计。
  const result = await deps.finish.finishReport({ operationId: operation.id, now: command.now })
  if (result.kind === 'existing') return { kind: 'existing', operation: result.operation, report: result.report }
  return { kind: 'completed', action: 'reject', operation: result.operation, report: result.report }
}
