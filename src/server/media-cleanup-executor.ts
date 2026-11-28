import { verifyCleanupRefund, type CleanupRefundDependencies } from './cleanup-refund'
import type { MediaCleanupFinishStore, MediaCleanupOperationRow, MediaCleanupQueryStore } from './media-cleanup-store'
import type { StorageCapability } from './platform/contracts'
import type { TakedownRow } from './domain/rows'

/** 只接清理域的真实存储及单键对象删除能力，不持有平台环境或通知能力。 */
export interface MediaCleanupExecutorDependencies {
  query: MediaCleanupQueryStore
  refund: CleanupRefundDependencies
  finish: MediaCleanupFinishStore
  objects: Pick<StorageCapability, 'delete'>
}

/** 只有本次完成赢家拥有首次统计；existing不猜历史NULL来源。 */
export type MediaCleanupExecutionResult = { operation: MediaCleanupOperationRow; report: TakedownRow | null } & (
  | { kind: 'existing' }
  | { kind: 'completed'; generations: number; uploads: number; blocked: boolean; owners: { userId: string; videos: number }[] }
)

/** 持久计划先完整授权，再退款、删对象及收尾；未知错误直接保留，不伪称跨服务回滚。 */
export async function executeMediaCleanup(deps: MediaCleanupExecutorDependencies, operationId: string,
  now: string): Promise<MediaCleanupExecutionResult> {
  const operation = await deps.query.findOperation(operationId)
  if (!operation || operation.kind !== 'takedown' || operation.action !== 'remove') {
    throw new Error(`Cleanup requires a takedown remove operation: ${operationId}`)
  }
  if (operation.status === 'completed') {
    // 原生existing分支只重放历史，不读取旧NULL目标或重新授予物理删除权限。
    const result = await deps.finish.finishReport({ operationId, now })
    if (result.kind !== 'existing') throw new Error(`Completed cleanup did not replay existing: ${operationId}`)
    return { kind: 'existing', operation: result.operation, report: result.report }
  }
  if (operation.status !== 'prepared') throw new Error(`Cleanup operation is not prepared: ${operationId}`)
  const targets = await deps.query.listTargets(operationId)
  // 必须扫完全量，包括末项；任何未知来源或错计划目标都先于所有退款及对象副作用拒绝。
  for (const target of targets) {
    if (target.operation_id !== operationId || target.captured_live === null) {
      throw new Error(`Cleanup target is not authorized: ${operationId}/${target.kind}/${target.target_id}`)
    }
  }
  for (const target of targets) {
    if (target.kind === 'generation' && target.refund_required === 1) {
      await verifyCleanupRefund(deps.refund, target, now)
    }
  }
  // 所有财务证明成功后才触碰对象；冻结NULL跳过，空串仍为真实单键，重试可重复删除。
  const keys = new Set<string>()
  for (const target of targets) {
    if (target.r2_key !== null) keys.add(target.r2_key)
    if (target.poster_key !== null) keys.add(target.poster_key)
  }
  for (const key of keys) await deps.objects.delete(key)
  const finished = await deps.finish.finishReport({ operationId, now })
  if (finished.kind === 'existing') return { kind: 'existing', operation: finished.operation, report: finished.report }
  // 只为本次完成赢家统计；借来目标不计首次数量，作者资格独立沿捕获时notify_owner。
  const owners = new Map<string, number>()
  let generations = 0, uploads = 0
  for (const target of targets) {
    if (target.captured_live === 1) {
      if (target.kind === 'generation') generations++
      else uploads++
    }
    if (target.kind === 'generation' && target.notify_owner === 1) {
      owners.set(target.user_id, (owners.get(target.user_id) ?? 0) + 1)
    }
  }
  return { kind: 'completed', operation: finished.operation, report: finished.report,
    generations, uploads, blocked: finished.operation.sha256 !== null,
    owners: [...owners].map(([userId, videos]) => ({ userId, videos })) }
}
