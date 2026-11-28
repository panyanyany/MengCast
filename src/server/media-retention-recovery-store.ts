import type { MediaCleanupOperationRow } from './media-cleanup-store'

/** 可信宿主提供ISO阈值与有界数量；候选读取及冷却不授予删除权限或独占租约。 */
export interface MediaRetentionRecoveryStore {
  /** 仅两类retention prepared，NULL优先，再按attempt/created/id公平轮转。 */
  dueIds(input: { eligibleBefore: string; limit: number }): Promise<string[]>
  /** 单条条件写重核全部资格，仅推进last_attempt_at，执行仍须校验完整计划。 */
  claimAttempt(input: { id: string; now: string; eligibleBefore: string }): Promise<MediaCleanupOperationRow | null>
}
