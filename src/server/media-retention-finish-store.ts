import type { MediaCleanupOperationRow } from './media-cleanup-store'

/** 只收尾已冻结的到期计划；不接对象键、举报或外部副作用能力。 */
export interface MediaRetentionFinishStore {
  /** 首次完整核验计划及存续来源后原子清键/完成；completed只读重放历史。 */
  finishRetention(command: { operationId: string; now: string }): Promise<{
    kind: 'completed' | 'existing'
    operation: MediaCleanupOperationRow
  }>
}
