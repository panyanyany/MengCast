import { findStyle } from '#/config/site'
import type { GenerationRow } from '../domain/rows'
import type { GenerationSubmissionRow } from './submission-store'

export type SubmissionRecovery = 'not-applicable' | 'terminal' | 'awaiting-reconciliation' | 'poll-restored' | 'ineligible'

type PaidProvider = 'fal' | 'nanoapi' | 'yir'
interface ProviderJobs {
  submit(id: string): Promise<unknown>
  poll(id: string): Promise<unknown>
}

/** 共用持久provider/stage分派；平台只注入原生读取与具体任务服务。 */
export function createVideoJobHandlers(options: {
  readGeneration(id: string): Promise<GenerationRow | null>
  readInitial(id: string): Promise<GenerationSubmissionRow | null>
  singles: Record<PaidProvider, ProviderJobs>
  yir: ProviderJobs
  mock: ProviderJobs
  reportUnknown(generationId: string, provider: string): void
}) {
  async function run(kind: 'submit' | 'poll', id: string, row: GenerationRow | null): Promise<SubmissionRecovery> {
    if (!row || row.removed_at !== null || row.expired_at !== null || !['queued', 'processing'].includes(row.status)) return 'terminal'
    if (row.provider === 'mock') { await options.mock[kind](id); return 'not-applicable' }
    if (row.provider !== 'fal' && row.provider !== 'nanoapi' && row.provider !== 'yir') throw new Error('Unsupported persisted video provider')
    const plan = await options.readInitial(id)
    // 旧processing及曾回退的queued可能已经付费；只诊断，定时恢复按原created终局。
    if (!plan && (row.status !== 'queued' || row.attempts !== 0 || row.provider_request_id !== null)) {
      options.reportUnknown(id, row.provider); return 'awaiting-reconciliation'
    }
    if (plan && plan.retired_at !== null) return 'terminal'
    if (plan && plan.provider !== row.provider) throw new Error('Persisted video provider mismatch')
    const scene = plan ? plan.stage === 'scene' : row.provider === 'yir' && !!findStyle(row.template_id)?.scene
    if (scene && row.provider !== 'yir') throw new Error('Persisted scene requires Yir')
    const result = await (scene ? options.yir : options.singles[row.provider])[kind](id)
    if (result === 'legacy' || result === 'pending' && kind === 'submit') {
      options.reportUnknown(id, row.provider)
      return 'awaiting-reconciliation'
    }
    return result === 'polled' ? 'poll-restored' : 'ineligible'
  }
  return { async submit(id: string) { await run('submit', id, await options.readGeneration(id)) },
    async poll(id: string) { await run('poll', id, await options.readGeneration(id)) },
    async restoreSubmission(id: string) {
      const row = await options.readGeneration(id)
      if (row?.provider === 'mock') return 'not-applicable' as const
      return run('submit', id, row)
    } }
}
