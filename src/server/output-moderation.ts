import type { ModerationVerdict } from './moderation'
import type { GenerationRow } from './domain/rows'
import { isProduction } from './util'

export type OutputModerationMode = 'frames' | 'off' | 'mock'
export interface OutputModerationConfiguration { OUTPUT_MODERATION?: string; APP_ENV?: string }
/** 旧实例缺省off；显式未知值和生产mock立即暴露。 */
export function outputModerationMode(config: OutputModerationConfiguration): OutputModerationMode {
  const mode = config.OUTPUT_MODERATION ?? 'off'
  if (mode === 'off' || mode === 'frames') return mode
  if (mode === 'mock' && !isProduction(config)) return mode
  throw new Error('Unsupported OUTPUT_MODERATION configuration')
}
/** 取样避免片尾外越界，短片只取中点。 */
export function frameTimes(seconds: number): number[] {
  const round = (n: number) => Math.round(n * 10) / 10
  return seconds < 3 ? [round(seconds / 2)] : [...new Set([1,round(seconds/2),round(seconds*0.8)])]
}
/** 抽帧由宿主实现，审核使用既有图片审核；依赖故障不得判为通过。 */
export function createOutputModerator(config: OutputModerationConfiguration, deps: {
  frames(key: string, seconds: readonly number[]): AsyncIterable<Uint8Array>
  checkImage(bytes: Uint8Array): Promise<ModerationVerdict>
}) {
  const mode = outputModerationMode(config)
  return async (row: GenerationRow, key: string): Promise<ModerationVerdict> => {
    if (mode === 'off') return { allowed: true }
    if (mode === 'mock') {
      const meta = JSON.parse(row.provider_meta ?? '{}') as { mockOutcome?: unknown }
      return { allowed: meta.mockOutcome !== 'output_reject', reason: 'mock_output_review' }
    }
    for await (const frame of deps.frames(key, frameTimes(row.duration_seconds))) {
      const result = await deps.checkImage(frame)
      if (!result.allowed) return result
    }
    return { allowed: true }
  }
}
