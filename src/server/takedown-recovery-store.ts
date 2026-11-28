import type { MediaCleanupOperationRow } from './media-cleanup-store'

/** 仅供可信宿主传入ISO阈值及有界数量；候选读取不授予执行权限。 */
export interface TakedownRecoveryStore {
  /** takedown的reserved/prepared且attempt为空或<=阈值；按NULL优先、attempt/created/id轮转。 */
  dueIds(input: { eligibleBefore: string; limit: number }): Promise<string[]>
  /** 原子重核资格并先持久推进attempt，只改last_attempt_at；冷却不等同长任务独占租约。 */
  claimAttempt(input: { id: string; now: string; eligibleBefore: string }): Promise<MediaCleanupOperationRow | null>
}
