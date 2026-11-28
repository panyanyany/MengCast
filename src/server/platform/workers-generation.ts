import { createGeneration as create, type GenerationCreateInput } from '../generation-create'
import { failGeneration as fail, type GenerationFailureDependencies } from '../generation-failure'
import { enqueueJob } from '../jobs'
import { notifyGenerationFinished } from './workers-notifications'
import { createD1GenerationCreateStore } from './database/d1-generation-create-store'
import { createD1GenerationFailureStore } from './database/d1-generation-failure-store'

/** Workers失败能力集中装配，公共退款服务只消费真实持久化能力。 */
export function createWorkersGenerationFailure(env: Env): GenerationFailureDependencies {
  return { store: createD1GenerationFailureStore(env.DB), notifyFinished: id => notifyGenerationFinished(env, id) }
}

/** 默认Workers创建仍经统一创建/扣费/入队补偿流程。 */
export function createGeneration(env: Env, input: GenerationCreateInput) {
  return create({ store: createD1GenerationCreateStore(env.DB),
    enqueueSubmit: id => enqueueJob(env, { kind: 'submit', generationId: id }),
    failure: createWorkersGenerationFailure(env) }, input)
}

/** 默认队列及维护失败沿统一退款服务，保持原幂等与通知时序。 */
export function failGeneration(env: Env, generationId: string, code: string, message: string) {
  return fail(createWorkersGenerationFailure(env), generationId, code, message)
}
