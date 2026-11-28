import { prepareCompletion } from './prepare-completion'
import type { PrepareOutput } from './output-processing'
import type { MockGenerationStore } from './mock-generation-store'
import type { GenerationPollStore } from './poll-store'
import type { GenerationCompletionStore } from './completion-store'
import type { GenerationFailureStore } from './failure-store'
import type { StorageCapability, QueueCapability } from '../platform/contracts'
import type { VideoProvider } from '../video/types'
import { notifyGenerationFinished, type NotificationDependencies } from '../notifications'
import { ApiError } from '../util'

export interface MockGenerationDependencies {
  arm: MockGenerationStore
  poll: GenerationPollStore
  completion: GenerationCompletionStore
  failure: GenerationFailureStore
  provider: Pick<VideoProvider, 'id' | 'status' | 'costCents'>
  storage: StorageCapability
  queue: QueueCapability
  notifications: NotificationDependencies
  prepareOutput?: PrepareOutput
  now(): string
}

/** 具体mock不经过付费initial计划；每次轮询都重读权威任务。 */
export async function pollMockGeneration(deps: MockGenerationDependencies, generationId: string) {
  const row = await deps.poll.read(generationId)
  if (!row || row.provider !== 'mock' || row.status !== 'processing' || !row.provider_request_id
    || row.removed_at !== null || row.expired_at !== null) return 'ineligible'
  if (deps.provider.id !== 'mock') throw new Error('Mock poll provider mismatch')
  const parsed: unknown = JSON.parse(row.provider_meta ?? 'null')
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid mock generation metadata')
  const requestId = row.provider_request_id
  async function fail(code: string, message: string) {
    if (await deps.failure.fail({ generationId, code, message, now: deps.now(), expectedRequestId: requestId })) {
      await notifyGenerationFinished(deps.notifications, generationId)
    }
    return 'failed'
  }
  const status = await deps.provider.status(requestId, Object.fromEntries(Object.entries(parsed)))
  if (status.state === 'pending') {
    if (status.next) throw new Error('Mock generation cannot advance to paid stage')
    if ((Date.parse(deps.now()) - Date.parse(row.created_at)) / 60_000 > 45) return fail('timeout', 'Generation timed out')
    if (await deps.poll.touchPending({ generationId, userId: row.user_id, provider: 'mock', requestId,
      attempts: row.attempts, now: deps.now() })) await deps.queue.enqueue({ kind: 'poll', generationId }, 2)
    return 'pending'
  }
  if (status.state === 'failed') return fail(status.code, status.message)
  if (!('r2Key' in status.output)) throw new Error('Mock output must be a template object')
  const source = await deps.storage.get(status.output.r2Key)
  if (!source) return fail('output_missing', `R2 object ${status.output.r2Key} not found`)
  const outputKey = `outputs/${row.user_id}/${generationId}.mp4`
  await deps.storage.put(outputKey, source.body, 'video/mp4')
  const command = { generationId, userId: row.user_id, outputKey, costCents: status.costCents ?? deps.provider.costCents(row.duration_seconds, row.template_id),
    now: deps.now(), expectedRequestId: requestId }
  const failure = await prepareCompletion(deps.completion, deps.prepareOutput, row, command)
  if (failure) return fail(failure.code, failure.message)

  if (await deps.completion.complete(command)) {
    await notifyGenerationFinished(deps.notifications, generationId)
    return 'succeeded'
  }
  // 同key合法成功赢家有对象所有权；失资格只补费用再删，不删除赢家输出。
  if (await deps.completion.hasValidOutput(command)) return 'succeeded'
  await deps.completion.recordCostIfMissing(command)
  await deps.storage.delete(outputKey)
  return 'discarded'
}

/** 保旧arm条件及404；实际并发轮询指定次数，禁止用enqueue冒完成。 */
export async function finishOwnedMock(deps: MockGenerationDependencies, userId: string, generationId: string, polls: number) {
  if (!await deps.arm.armOwned(userId, generationId)) throw new ApiError(404, 'not_found')
  await Promise.all(Array.from({ length: polls }, () => pollMockGeneration(deps, generationId)))
}
