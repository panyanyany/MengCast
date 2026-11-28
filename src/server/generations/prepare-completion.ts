import type { GenerationRow } from '../domain/rows'
import type { GenerationCompletionCommand, GenerationCompletionStore } from './completion-store'
import { PermanentOutputError, type PrepareOutput } from './output-processing'

/** 服务商已完成即幂等记成本；后处理失败不抹掉真实费用，也不提前完成或退款。 */
export async function prepareCompletion(
  completion: Pick<GenerationCompletionStore, 'recordCostIfMissing'>,
  prepare: PrepareOutput | undefined,
  row: GenerationRow,
  command: GenerationCompletionCommand,
): Promise<{ code: string; message: string } | null> {
  await completion.recordCostIfMissing(command)
  try {
    const verdict = prepare ? await prepare(row, command.outputKey) : { allowed: true as const }
    if (!verdict.allowed) {
      // 内部保留审核类别；用户提示不包含服务商细节或媒体内容。
      console.warn('Output review rejected', { generationId: row.id, reason: verdict.reason.slice(0, 250) })
      return { code: 'output_rejected', message: 'Output review rejected the video' }
    }
    return null
  } catch (error) {
    if (!(error instanceof PermanentOutputError)) throw error
    console.error('Permanent output processing failure', { generationId: row.id }, error)
    return { code: 'invalid_output', message: error.message }
  }
}
