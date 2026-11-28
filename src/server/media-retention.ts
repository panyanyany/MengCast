import type { MediaRetentionCandidateStore } from './media-retention-candidate-store'
import type { MediaRetentionRecoveryStore } from './media-retention-recovery-store'
import type { MediaRetentionUploadStore, MediaRetentionOutputStore } from './media-retention-store'
import { executeMediaRetention, type MediaRetentionExecutorDependencies } from './media-retention-executor'

export interface MediaRetentionDependencies {
  candidates: MediaRetentionCandidateStore
  recovery: MediaRetentionRecoveryStore
  upload: MediaRetentionUploadStore
  output: MediaRetentionOutputStore
  executor: MediaRetentionExecutorDependencies
  userId?: string
}
export interface MediaRetentionInput { now: string; uploadBefore: string | null; outputBefore: string | null }

/** 每类独立预算，恢复优先；候选不授予删除资格。 */
export async function runMediaRetention(deps: MediaRetentionDependencies, input: MediaRetentionInput) {
  const { now } = input
  const eligibleBefore = new Date(Date.parse(now) - 5 * 60_000).toISOString()
  const counts = { uploads: 0, outputs: 0 }
  const errors: unknown[] = []
  // 每项先推进冷却，避免删除毒项占满每轮第一页；这不替代原生收尾幂等。
  async function attempt(id: string) {
    const operation = await deps.recovery.claimAttempt({ id, now, eligibleBefore })
    if (operation === null) return
    try {
      const result = await executeMediaRetention(deps.executor, id, now)
      if (result.kind === 'existing') return
      if (result.operation.kind === 'retention_upload') counts.uploads++
      else if (result.operation.kind === 'retention_output') counts.outputs++
      else throw new Error(`Unexpected retention completion kind: ${id}`)
    } catch (error) {
      console.error(`[media-retention] ${id}`, error)
      errors.push(error)
    }
  }
  const pending = await deps.recovery.dueIds({ eligibleBefore, limit: 20 })
  for (const id of pending) await attempt(id)
  // 独立预算确保大量旧责任不耗尽新上传或成片的全部机会。
  if (input.uploadBefore !== null) {
    const ids = await deps.candidates.uploads({ eligibleBefore: input.uploadBefore, limit: 20, userId: deps.userId })
    for (const uploadId of ids) {
      const result = await deps.upload.claimUpload({ uploadId, eligibleBefore: input.uploadBefore, now })
      if (result.kind !== 'ineligible') await attempt(result.operation.id)
    }
  }
  if (input.outputBefore !== null) {
    const ids = await deps.candidates.outputs({ eligibleBefore: input.outputBefore, limit: 20, userId: deps.userId })
    for (const generationId of ids) {
      const result = await deps.output.claimOutput({ generationId, eligibleBefore: input.outputBefore, now })
      if (result.kind !== 'ineligible') await attempt(result.operation.id)
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Media retention failed')
  return counts
}
