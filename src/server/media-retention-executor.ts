import type { MediaCleanupQueryStore } from './media-cleanup-store'
import type { MediaRetentionFinishStore } from './media-retention-finish-store'
import type { StorageCapability } from './platform/contracts'
import { assertRetentionUploadPlan } from './media-retention-upload-plan'
import { assertRetentionOutputPlan } from './media-retention-output-plan'

/** 仅持有持久计划、原子收尾与单键删除，不承担退款、举报或通知。 */
export interface MediaRetentionExecutorDependencies {
  query: MediaCleanupQueryStore
  finish: MediaRetentionFinishStore
  objects: Pick<StorageCapability, 'delete'>
}

/** 完整冻结计划先授权，所有对象删除成功后才收尾；外部失败不假称数据库回滚。 */
export async function executeMediaRetention(deps: MediaRetentionExecutorDependencies, operationId: string,
  now: string): ReturnType<MediaRetentionFinishStore['finishRetention']> {
  const operation = await deps.query.findOperation(operationId)
  if (!operation || operation.id !== operationId
    || (operation.kind !== 'retention_upload' && operation.kind !== 'retention_output')) {
    throw new Error(`Retention requires an existing retention operation: ${operationId}`)
  }
  if (operation.status === 'completed') {
    // 历史完成不重读targets或授予删除；原生finish只读重放原完成时间。
    const result = await deps.finish.finishRetention({ operationId, now })
    if (result.kind !== 'existing') throw new Error(`Completed retention did not replay existing: ${operationId}`)
    return result
  }
  if (operation.status !== 'prepared') throw new Error(`Retention operation is not prepared: ${operationId}`)
  const targets = await deps.query.listTargets(operationId)
  // 全量校验先于任何delete，包括额外末项；NULL身份不可用空串补造。
  if (operation.kind === 'retention_upload') {
    if (operation.source_upload_id === null || operation.id !== `retention_upload:${operation.source_upload_id}`) {
      throw new Error(`Retention upload operation identity is inconsistent: ${operationId}`)
    }
    assertRetentionUploadPlan(operation.source_upload_id, operation, targets)
  } else {
    if (operation.source_id === null) throw new Error(`Retention output operation identity is inconsistent: ${operationId}`)
    assertRetentionOutputPlan(operation.source_id, operation, targets)
  }
  // 冻结NULL跳过，空串仍为真实key；重复键只删一次，失败直接保留原异常及prepared责任。
  const keys = new Set<string>()
  for (const target of targets) {
    if (target.r2_key !== null) keys.add(target.r2_key)
    if (target.poster_key !== null) keys.add(target.poster_key)
  }
  for (const key of keys) await deps.objects.delete(key)
  return deps.finish.finishRetention({ operationId, now })
}
