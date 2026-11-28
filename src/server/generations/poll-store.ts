import type { GenerationRow } from '../domain/rows'

/** 身份来自本次status调用前的持久快照，不接受浏览器授权。 */
export interface GenerationPollIdentity {
  generationId: string
  userId: string
  provider: string
  requestId: string
  attempts: number
}

/** 读不授予HTTP权限；心跳也不是独占租约或删除权限。 */
export interface GenerationPollStore {
  read(generationId: string): Promise<GenerationRow | null>
  touchPending(command: GenerationPollIdentity & { now: string }): Promise<boolean>
}
