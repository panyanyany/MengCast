import { prepareCompletion } from './prepare-completion'
import type { PrepareOutput } from './output-processing'
import { singlePollDelay } from './poll-delay'
import type { GenerationPollStore } from './poll-store'
import type { InitialSubmissionStore } from './submission-store'
import type { GenerationCompletionStore } from './completion-store'
import type { GenerationFailureStore } from './failure-store'
import { downloadOutput, type OutputWriter } from './output-download'
import { notifyGenerationFinished, type NotificationDependencies } from '../notifications'
import type { QueueCapability, StorageCapability } from '../platform/contracts'
import { VideoProviderError, type VideoProvider } from '../video/types'

export interface SinglePollDependencies {
  providerId: 'fal' | 'nanoapi' | 'yir'
  poll: GenerationPollStore
  submission: Pick<InitialSubmissionStore, 'readInitial'>
  completion: GenerationCompletionStore
  failure: GenerationFailureStore
  provider: Pick<VideoProvider, 'status' | 'costCents'>
  writer: OutputWriter
  objects: Pick<StorageCapability, 'delete'>
  queue: QueueCapability
  notifications: NotificationDependencies
  outputTransport?: typeof fetch
  prepareOutput?: PrepareOutput
  now(): string
}

/** 只处理持久single accepted；多阶段必须由独立持久编排处理。 */
export async function pollSingleGeneration(deps: SinglePollDependencies, generationId: string) {
  const label = { fal: 'Fal', nanoapi: 'NanoAPI', yir: 'Yir' }[deps.providerId]
  const row = await deps.poll.read(generationId)
  if (!row || row.provider !== deps.providerId || row.status !== 'processing' || row.removed_at !== null || row.expired_at !== null) return 'ineligible'
  const plan = await deps.submission.readInitial(generationId)
  if (!plan) return 'legacy'
  if (plan.stage !== 'single' || plan.phase !== 'accepted' || plan.retired_at !== null || plan.provider !== deps.providerId
    || plan.user_id !== row.user_id || plan.request_id === null || plan.result_meta === null || plan.accepted_at === null
    || row.provider_request_id !== plan.request_id || row.provider_meta !== plan.result_meta
    || row.started_at !== plan.accepted_at || row.attempts !== 1 || row.refunded !== 0) return 'ineligible'
  const meta: unknown = JSON.parse(plan.result_meta)
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error(`Invalid accepted ${label} metadata`)
  // Yir旧status可因scene metadata发起付费第二步，必须在调用status前拒绝，不等next返回。
  if (deps.providerId === 'yir' && 'stage' in meta) throw new Error('Yir single metadata cannot contain another stage')
  const requestId = plan.request_id
  const identity = { generationId, userId: row.user_id, provider: deps.providerId, requestId, attempts: 1 }
  /** 请求条件在原生退款事务内核验，只有首次退款赢家通知。 */
  async function fail(code: string, message: string) {
    if (await deps.failure.fail({ generationId, code, message, now: deps.now(), expectedRequestId: requestId })) {
      await notifyGenerationFinished(deps.notifications, generationId)
    }
    return 'failed'
  }
  let status
  try { status = await deps.provider.status(requestId, Object.fromEntries(Object.entries(meta))) }
  catch (error) {
    if (error instanceof VideoProviderError && !error.retryable) return fail(error.code, error.message)
    throw error
  }
  if (status.state === 'pending') {
    if (status.next) throw new Error(`${label} single submission cannot advance to another paid stage`)
    if ((Date.parse(deps.now()) - Date.parse(row.created_at)) / 60_000 > 45) return fail('timeout', 'Generation timed out')
    if (await deps.poll.touchPending({ ...identity, now: deps.now() })) await deps.queue.enqueue({ kind: 'poll', generationId }, singlePollDelay(deps.providerId))
    return 'pending'
  }
  if (status.state === 'failed') return fail(status.code, status.message)
  if (!('url' in status.output)) throw new Error(`${label} single output must be an external URL`)
  const outputKey = `outputs/${row.user_id}/${generationId}.mp4`
  if (!await downloadOutput(deps.writer, status.output.url, outputKey, undefined, deps.outputTransport)) {
    return fail('output_too_large', 'Provider output exceeds the size limit')
  }
  const command = { generationId, userId: row.user_id, outputKey, now: deps.now(), expectedRequestId: requestId,
    costCents: status.costCents ?? deps.provider.costCents(row.duration_seconds, row.template_id) }
  const failure = await prepareCompletion(deps.completion, deps.prepareOutput, row, command)
  if (failure) return fail(failure.code, failure.message)

  if (await deps.completion.complete(command)) {
    await notifyGenerationFinished(deps.notifications, generationId)
    return 'succeeded'
  }
  // 同key合法成功赢家拥有对象；失资格只补原请求成本再删除，不反向取账户/清理锁。
  if (await deps.completion.hasValidOutput(command)) return 'succeeded'
  await deps.completion.recordCostIfMissing(command)
  await deps.objects.delete(outputKey)
  return 'discarded'
}
