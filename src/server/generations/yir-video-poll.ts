import { prepareCompletion } from './prepare-completion'
import type { SinglePollDependencies } from './single-poll'
import type { VideoSubmissionStore } from './video-submission-store'
import type { createYirVideoProvider } from '../video/yir-video'
import { downloadOutput } from './output-download'
import { notifyGenerationFinished } from '../notifications'
import { VideoProviderError } from '../video/types'

export interface YirVideoPollDependencies extends Omit<SinglePollDependencies, 'providerId' | 'provider'> {
  video: Pick<VideoSubmissionStore, 'readVideo'>
  provider: ReturnType<typeof createYirVideoProvider>
}
/** 实际0不能被fallback覆盖；旧未知只能从首次付费前冻结的continuation取video估算。 */
function frozenTotalCost(sceneCost: number, actualVideo: number | undefined, continuation: string | null) {
  let videoCost = actualVideo
  if (videoCost === undefined) {
    const stored: unknown = continuation === null ? null : JSON.parse(continuation)
    if (!stored || typeof stored !== 'object' || !('costs' in stored) || !stored.costs || typeof stored.costs !== 'object'
      || !('videoCents' in stored.costs) || typeof stored.costs.videoCents !== 'number'
      || !Number.isSafeInteger(stored.costs.videoCents) || stored.costs.videoCents <= 0) throw new Error('Frozen Yir video cost is unavailable')
    videoCost = stored.costs.videoCents
  }
  const total = sceneCost + videoCost
  if (!Number.isSafeInteger(sceneCost) || sceneCost < 0 || !Number.isSafeInteger(videoCost) || videoCost < 0
    || !Number.isSafeInteger(total) || total > 2147483647) throw new Error('Invalid frozen Yir total cost')
  return total
}
/** 专用accepted video只读轮询，绝不调用含paid-next的旧Yir.status(scene)。 */
export async function pollYirVideo(deps: YirVideoPollDependencies, generationId: string) {
  const row = await deps.poll.read(generationId), video = await deps.video.readVideo(generationId)
  if (!row || row.provider !== 'yir' || row.status !== 'processing' || row.refunded !== 0 || row.attempts !== 1
    || row.removed_at !== null || row.expired_at !== null) return 'ineligible' as const
  if (!video) return 'legacy' as const
  if (video.stage !== 'video' || video.provider !== 'yir' || video.phase !== 'accepted' || video.retired_at !== null
    || video.user_id !== row.user_id || video.request_id === null || video.result_meta === null || video.accepted_at === null
    || video.request_id !== row.provider_request_id || video.result_meta !== row.provider_meta || video.accepted_at !== row.started_at)
    return 'ineligible' as const
  const scene = await deps.submission.readInitial(generationId)
  if (!scene || scene.provider !== 'yir' || scene.stage !== 'scene' || scene.phase !== 'accepted' || scene.retired_at !== null
    || scene.user_id !== video.user_id || scene.auth_identity !== video.auth_identity) return 'ineligible' as const
  const meta: unknown = JSON.parse(video.result_meta)
  if (!meta || typeof meta !== 'object' || Array.isArray(meta) || Object.keys(meta).sort().join(',') !== 'sceneCostCents,stage'
    || !('stage' in meta) || meta.stage !== 'video' || !('sceneCostCents' in meta)
    || video.scene_cost_cents === null || meta.sceneCostCents !== video.scene_cost_cents) throw new Error('Invalid accepted Yir video metadata')
  const requestId = video.request_id, identity = { generationId, userId: row.user_id, provider: 'yir', requestId, attempts: 1 }
  async function fail(code: string, message: string) {
    if (await deps.failure.fail({ generationId, expectedRequestId: requestId, code, message, now: deps.now() }))
      await notifyGenerationFinished(deps.notifications, generationId)
    return 'failed' as const
  }
  const created = Date.parse(row.created_at), now = Date.parse(deps.now())
  if (!Number.isFinite(created) || !Number.isFinite(now)) throw new Error('Invalid Yir task time')
  if ((now - created) / 60_000 > 45) return fail('timeout', 'Generation timed out')
  let status
  try { status = await deps.provider.status(requestId, video.auth_identity) }
  catch (error) { if (error instanceof VideoProviderError && !error.retryable) return fail(error.code, error.message); throw error }
  if (status.state === 'pending') {
    if ('next' in status) throw new Error('Yir video cannot advance another paid stage')
    if (await deps.poll.touchPending({ ...identity, now: deps.now() })) await deps.queue.enqueue({ kind: 'poll', generationId }, 20)
    return 'pending' as const
  }
  if (status.state === 'failed') return fail(status.code, status.message)
  const costCents = frozenTotalCost(video.scene_cost_cents, status.costCents, scene.continuation_body)
  const outputKey = `outputs/${row.user_id}/${generationId}.mp4`
  if (!await downloadOutput(deps.writer, status.output.url, outputKey, undefined, deps.outputTransport))
    return fail('output_too_large', 'Provider output exceeds the size limit')
  const command = { generationId, userId: row.user_id, expectedRequestId: requestId, outputKey, costCents, now: deps.now() }
  const failure = await prepareCompletion(deps.completion, deps.prepareOutput, row, command)
  if (failure) return fail(failure.code, failure.message)

  if (await deps.completion.complete(command)) { await notifyGenerationFinished(deps.notifications, generationId); return 'succeeded' as const }
  // 新持久video请求不可轮换；scene只产图像、不写此key。同key成功赢家的合法输出必须保留。
  if (await deps.completion.hasValidOutput(command)) return 'succeeded' as const
  await deps.completion.recordCostIfMissing(command)
  await deps.objects.delete(outputKey)
  return 'discarded' as const
}
