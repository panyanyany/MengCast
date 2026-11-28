import { failGeneration, type GenerationFailureDependencies } from './generation-failure'
import type { GenerationCreateCommand, GenerationCreateStore } from './generations/creation-store'
import type { GenerationRow } from './domain/rows'
import { ApiError, createId, nowIso } from './util'

export type GenerationCreateInput = Omit<GenerationCreateCommand, 'id' | 'now'>
export interface GenerationCreateDependencies {
  store: GenerationCreateStore
  enqueueSubmit(generationId: string): Promise<void>
  failure: GenerationFailureDependencies
}

/** 创建扣费提交后才允许入队；入队失败通过原生退款补偿。 */
export async function createGeneration(deps: GenerationCreateDependencies, input: GenerationCreateInput): Promise<GenerationRow> {
  const command = { ...input, id: createId('gen'), now: nowIso() }
  const row = await deps.store.create(command)
  try {
    await deps.enqueueSubmit(row.id)
  } catch (error) {
    console.error('enqueue failed', error)
    // 退款异常必须原样上抛，保留已提交借记和待补偿任务，不能伪装成成功退款的 503。
    await failGeneration(deps.failure, row.id, 'enqueue_failed', 'Could not enqueue job')
    throw new ApiError(503, 'queue_unavailable')
  }
  return row
}
