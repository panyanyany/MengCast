import { prepareMediaCleanupHash } from './media-cleanup-hash'
import type { MediaCleanupCaptureStore, MediaCleanupOperationRow, MediaCleanupQueryStore } from './media-cleanup-store'
import type { StorageCapability } from './platform/contracts'

/** 显式准备能力只含实际读取、捕获和事务外对象读取。 */
export interface MediaCleanupPrepareDependencies {
  query: MediaCleanupQueryStore
  capture: MediaCleanupCaptureStore
  objects: Pick<StorageCapability, 'get'>
}

/** 沿冻结来源准备原生计划；不执行退款、物理删除或提交后通知。 */
export async function prepareMediaCleanup(deps: MediaCleanupPrepareDependencies, operationId: string,
  now: string): Promise<MediaCleanupOperationRow> {
  const operation = await deps.query.findOperation(operationId)
  if (!operation || operation.kind !== 'takedown' || operation.action !== 'remove') {
    throw new Error(`Cleanup preparation requires a takedown remove operation: ${operationId}`)
  }
  // 既有阶段直接重放，不重新取对象、读取旧NULL目标或推断首次统计。
  if (operation.status === 'prepared' || operation.status === 'completed') return operation
  // 普通读取已经结束；get及流读取发生在原生capture事务之前，未知错误直接上抛。
  const sha256 = await prepareMediaCleanupHash(operation, deps.objects)
  const captured = await deps.capture.captureReport({ operationId, sha256, now })
  return captured.operation
}
