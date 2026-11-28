import type { MediaCleanupOperationRow, MediaCleanupTargetRow } from './media-cleanup-store'

/** 两库共用持久成片计划的自证校验；不依赖当前来源或重授清理资格。 */
export function assertRetentionOutputPlan(generationId: string, operation: MediaCleanupOperationRow,
  targets: MediaCleanupTargetRow[]): void {
  const id = `retention_output:${generationId}`
  if (operation.id !== id || operation.kind !== 'retention_output'
    || !['prepared', 'completed'].includes(operation.status) || operation.source_id !== generationId
    || operation.source_user_id === null || operation.source_r2_key === null || operation.source_upload_id === null
    || operation.sha256 !== null || operation.source_upload_expired_at !== null || operation.report_id !== null
    || operation.action !== null || operation.admin_id !== null || operation.resolution_note !== null
    || operation.prepared_at === null) {
    throw new Error('Retention output operation identity is inconsistent')
  }
  const target = targets[0]
  // hash及上传关联是冻结历史；空串合法，不能从当前行反推自洽历史已损坏。
  if (targets.length !== 1 || !target || target.operation_id !== id || target.kind !== 'generation'
    || target.target_id !== generationId || target.user_id !== operation.source_user_id
    || target.r2_key !== operation.source_r2_key || target.captured_live !== 1
    || target.refund_required !== 0 || target.notify_owner !== 0) {
    throw new Error('Retention output target is inconsistent')
  }
}
