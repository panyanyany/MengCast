import type { MediaCleanupOperationRow, MediaCleanupTargetRow } from './media-cleanup-store'

/** 可信宿主计算截止时间；只认领指定上传，不接受外部对象键或计划编号。 */
export interface RetentionUploadCommand {
  uploadId: string
  eligibleBefore: string
  now: string
}

/** prepared授予冻结目标的后续执行资格，不证明物理对象已经删除。 */
export type RetentionClaimResult =
  | { kind: 'prepared' | 'existing'; operation: MediaCleanupOperationRow; targets: MediaCleanupTargetRow[] }
  | { kind: 'ineligible' }

/** 原子冻结到期上传；已有稳定计划优先于当前来源资格，重放不得覆盖快照。 */
export interface MediaRetentionUploadStore {
  claimUpload(command: RetentionUploadCommand): Promise<RetentionClaimResult>
}

/** 可信宿主指定生成及截止时间；输出认领不接受对象键或借来媒体范围。 */
export interface RetentionOutputCommand {
  generationId: string
  eligibleBefore: string
  now: string
}

/** 原子冻结自身live成片；准备仅表示责任持久化，尚未执行物理删除。 */
export interface MediaRetentionOutputStore {
  claimOutput(command: RetentionOutputCommand): Promise<RetentionClaimResult>
}
