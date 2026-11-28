import type { MediaCleanupOperationRow, MediaCleanupTargetRow } from './media-cleanup-store'

/** 两库共用冻结身份与单上传目标校验；不访问来源、驱动或外部对象。 */
export function assertRetentionUploadPlan(uploadId: string, operation: MediaCleanupOperationRow, targets: MediaCleanupTargetRow[]): void {
  const id = `retention_upload:${uploadId}`
  if (operation.kind !== 'retention_upload' || !['prepared', 'completed'].includes(operation.status)
    || operation.source_upload_id !== uploadId || operation.source_id !== null || operation.sha256 !== null
    || operation.source_user_id === null || operation.source_r2_key === null || operation.source_upload_expired_at !== null
    || operation.report_id !== null || operation.action !== null || operation.admin_id !== null || operation.resolution_note !== null
    || operation.prepared_at === null) {
    throw new Error('Retention operation identity is inconsistent')
  }
  const target = targets[0]
  if (targets.length !== 1 || !target || target.operation_id !== id || target.kind !== 'upload'
    || target.target_id !== uploadId || target.user_id !== operation.source_user_id || target.r2_key !== operation.source_r2_key
    || target.poster_key !== null || target.captured_live !== 1 || target.refund_required !== 0 || target.notify_owner !== 0) {
    throw new Error('Retention upload target is inconsistent')
  }
}
