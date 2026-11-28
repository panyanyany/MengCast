import type { GenerationFailureStore } from './generations/failure-store'
import { nowIso } from './util'

export interface GenerationFailureDependencies {
  store: GenerationFailureStore
  notifyFinished(generationId: string): Promise<void>
}

/** 原生失败与退款先提交，只有本次转换成功才通知；通知失败不能撤销已提交的退款。 */
export async function failGeneration(deps: GenerationFailureDependencies, generationId: string, code: string, message: string) {
  const now = nowIso()
  const changed = await deps.store.fail({ generationId, code: code.slice(0, 100), message: message.slice(0, 1000), now })
  if (changed) await deps.notifyFinished(generationId)
  return changed
}
