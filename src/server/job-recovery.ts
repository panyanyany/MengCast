import type { GenerationRow } from './domain/rows'
import type { InitialSubmissionStore } from './generations/submission-store'
import type { VideoJobMessage } from './platform/queue'

/** 候选读取不授予付费HTTP；执行者仍必须通过原生持久准入。 */
export interface JobRecoveryStore {
  scanStale(before: string): Promise<GenerationRow[]>
  readInitial: InitialSubmissionStore['readInitial']
}
export interface JobRecoveryDependencies {
  store: JobRecoveryStore
  enqueue(message: VideoJobMessage): Promise<void>
  fail(generationId: string, code: string, message: string): Promise<unknown>
  reportUnknown(generationId: string, provider: string): void
}

/** 共用原五分钟漏投及45分钟终局规则，不重置任务创建时间或提交事实。 */
export async function recoverStaleJobs(deps: JobRecoveryDependencies, now: number) {
  const staleBefore = new Date(now - 5 * 60_000).toISOString()
  const timeoutBefore = new Date(now - 45 * 60_000).toISOString()
  for (const generation of await deps.store.scanStale(staleBefore)) {
    if (generation.created_at < timeoutBefore) {
      await deps.fail(generation.id, 'timeout', 'Generation timed out')
    } else if (generation.status === 'queued') {
      await deps.enqueue({ kind: 'submit', generationId: generation.id })
    } else if (generation.provider_request_id) {
      await deps.enqueue({ kind: 'poll', generationId: generation.id })
    } else if (['fal', 'nanoapi', 'yir'].includes(generation.provider)) {
      const initial = await deps.store.readInitial(generation.id)
      if (initial && initial.provider === generation.provider && initial.retired_at === null
        && (initial.phase === 'prepared' || initial.phase === 'accepted')) {
        await deps.enqueue({ kind: 'submit', generationId: generation.id })
      } else deps.reportUnknown(generation.id, generation.provider)
    } else deps.reportUnknown(generation.id, generation.provider)
  }
}
