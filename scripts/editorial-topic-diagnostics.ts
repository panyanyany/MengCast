import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { EditorialProviderError } from './editorial-retry.ts'

export type TopicDiagnosticStage = 'analysis' | 'search' | 'source' | 'planning'

export type EditorialPlanningPhase = 'story-selection' | 'visual-needs' | 'candidate-assessment' | 'visual-gap-actions' | 'linked-excerpt' | 'final-rundown' | 'rundown-repair' |
  'independent-review' | 'media-request' | 'source-inspection' | 'material-preparation' | 'topic-analysis'

export type EditorialPlanningFailure = {
  phase: EditorialPlanningPhase
  errorCode: string
  field?: string
  allowedIds?: string[]
  status?: number
  stepId?: string
}

export type EditorialPlanningDiagnostic = { phase: EditorialPlanningPhase; stepId: string; result: 'started' | 'received' | 'failed' | 'validated' | 'partial'; elapsedMs: number } &
  Partial<Omit<EditorialPlanningFailure, 'phase' | 'stepId'>>

export type EditorialPlanningDiagnosticSink = (event: EditorialPlanningDiagnostic) => void

const planningStep = new AsyncLocalStorage<{ phase: EditorialPlanningPhase; stepId: string }>()

/** 关联当前模型请求的供应商轮次和同一步的校验结果。 */
export function currentEditorialPlanningStep() {
  return planningStep.getStore()
}

/** 只带程序生成的字段路径、错误分类和已登记的候选编号。 */
export class EditorialPlanningError extends Error {
  readonly detail: EditorialPlanningFailure

  constructor(message: string, detail: EditorialPlanningFailure) {
    super(message)
    const allowedIds = detail.allowedIds?.filter(id => /^(?:s[1-8](?:-v[1-4])?|[a-f0-9]{24}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/u.test(id)).slice(0, 24)
    const stepId = detail.stepId ?? currentEditorialPlanningStep()?.stepId
    this.detail = { ...detail, ...(allowedIds && { allowedIds }), ...(stepId && { stepId }) }
  }
}

/** 区分收到响应和通过校验。供应商内容和动态异常消息都不写入诊断。 */
export async function observeEditorialPlanning<T>(phase: EditorialPlanningPhase, diagnostic: EditorialPlanningDiagnosticSink | undefined,
  action: (received: () => void) => T | Promise<T>): Promise<T> {
  const step = { phase, stepId: randomUUID() }
  return planningStep.run(step, async () => {
    const start = performance.now()
    const elapsed = () => Math.round(performance.now() - start)
    diagnostic?.({ ...step, result: 'started', elapsedMs: 0 })
    try {
      const result = await action(() => diagnostic?.({ ...step, result: 'received', elapsedMs: elapsed() }))
      diagnostic?.({ ...step, result: 'validated', elapsedMs: elapsed() })
      return result
    } catch (error) {
      if (error instanceof EditorialPlanningError) {
        diagnostic?.({ ...error.detail, ...step, result: 'failed', elapsedMs: elapsed() })
        throw error
      }
      const providerError = error instanceof Error && error.cause instanceof EditorialProviderError ? error.cause : undefined
      const classified = new EditorialPlanningError('文本服务没有返回可用的声画计划。', {
        phase, errorCode: providerError ? 'planning-model-' + providerError.code : 'planning-model-response',
        ...(providerError?.status !== undefined && { status: providerError.status }),
      })
      diagnostic?.({ ...classified.detail, ...step, result: 'failed', elapsedMs: elapsed() })
      throw classified
    }
  })
}

export type TopicDiagnostic = {
  stage: TopicDiagnosticStage
  result: string
  provider?: string
  host?: string
  status?: number
  candidates?: number
  accepted?: number
  index?: number
  attempt?: number
  attemptFinished?: boolean
  bytes?: number
  limitBytes?: number
  sizeSource?: 'declared' | 'read'
} & Partial<Pick<EditorialPlanningDiagnostic, 'phase' | 'stepId' | 'errorCode' | 'field' | 'allowedIds' | 'elapsedMs'>>

export type TopicDiagnosticSink = (event: TopicDiagnostic) => void
