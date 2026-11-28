import type { TakedownRow } from './domain/rows'

/** 已持久捕获的清理来源快照；reserved本身不授予物理删除权限。 */
export interface MediaCleanupOperationRow {
  id: string
  kind: 'takedown' | 'retention_upload' | 'retention_output'
  status: 'reserved' | 'prepared' | 'completed'
  created_at: string
  source_id: string | null
  report_id: string | null
  action: 'remove' | 'reject' | null
  admin_id: string | null
  resolution_note: string | null
  source_upload_id: string | null
  source_user_id: string | null
  source_r2_key: string | null
  source_sha256: string | null
  source_upload_expired_at: string | null
  sha256: string | null
  prepared_at: string | null
  completed_at: string | null
  last_attempt_at: string | null
}

/** 捕获时保存的对象及业务资格；不依赖来源行继续存在。 */
export interface MediaCleanupTargetRow {
  operation_id: string
  kind: 'upload' | 'generation'
  target_id: string
  user_id: string
  r2_key: string | null
  poster_key: string | null
  refund_required: 0 | 1
  notify_owner: 0 | 1
  /** NULL为历史来源未知；读取不得根据当前来源状态猜测分类。 */
  captured_live: 0 | 1 | null
}

/** 三个独立普通读，不提供认领、删除权限或跨调用一致快照。 */
export interface MediaCleanupQueryStore {
  findOperation(id: string): Promise<MediaCleanupOperationRow | null>
  findByReport(reportId: string): Promise<MediaCleanupOperationRow | null>
  listTargets(operationId: string): Promise<MediaCleanupTargetRow[]>
}

/** 已校验的举报动作；存储内部推导稳定操作ID，不接受外部计划编号。 */
export interface MediaCleanupReportClaimCommand {
  reportId: string
  action: 'remove' | 'reject'
  generationId: string | null
  adminId: string
  note: string | null
  now: string
}

/** 既有计划优先于当前来源资格；仅认领，不意味着清理已执行。 */
export type MediaCleanupReportClaimResult =
  | { kind: 'reserved' | 'existing'; operation: MediaCleanupOperationRow }
  | { kind: 'not_found' | 'already_resolved' | 'generation_not_found' | 'conflict' }

/** 原子冻结首次举报动作和来源快照，重试不得覆盖参数。 */
export interface MediaCleanupReportStore {
  reserveReport(command: MediaCleanupReportClaimCommand): Promise<MediaCleanupReportClaimResult>
}

/** 哈希已在事务外计算；只能补原未知值，不能重定向已知来源范围。 */
export interface MediaCleanupReportCaptureCommand {
  operationId: string
  sha256: string | null
  now: string
}

/** prepared目标冻结供后续执行；本能力不触发退款、通知或物理删除。 */
export interface MediaCleanupCaptureStore {
  captureReport(command: MediaCleanupReportCaptureCommand): Promise<{
    kind: 'prepared' | 'existing'
    operation: MediaCleanupOperationRow
    targets: MediaCleanupTargetRow[]
  }>
}

/** 单计划数据库收尾；不证明物理删除或完整退款历史，不执行外部副作用。 */
export interface MediaCleanupFinishStore {
  finishReport(command: { operationId: string; now: string }): Promise<{
    kind: 'completed' | 'existing'
    operation: MediaCleanupOperationRow
    report: TakedownRow | null
  }>
}
