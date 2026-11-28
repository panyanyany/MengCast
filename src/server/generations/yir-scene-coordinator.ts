import { runSceneFile, type SceneFileDependencies } from './scene-file-service'
import { runVideoSubmission, type VideoSubmissionDependencies } from './video-submission-service'
import { VideoPlanConflict, type VideoSubmissionStore } from './video-submission-store'
import type { GenerationPollStore } from './poll-store'
import type { QueueCapability } from '../platform/contracts'
import type { createYirSceneProvider } from '../video/yir-scene'
import { notifyGenerationFinished } from '../notifications'
import { VideoProviderError } from '../video/types'

export interface YirSceneDependencies extends Omit<SceneFileDependencies, 'readSceneBytes' | 'poll'> {
  poll: GenerationPollStore
  scene: ReturnType<typeof createYirSceneProvider>
  queue: QueueCapability
  video: Omit<VideoSubmissionDependencies, 'store'> & { store: VideoSubmissionStore }
}
/** 只协调持久scene责任；已有video先恢复，任何unknown均不借legacy status重发付费。 */
export async function advanceYirScene(deps: YirSceneDependencies, generationId: string) {
  const video = await deps.video.store.readVideo(generationId), live = await deps.poll.read(generationId)
  if (!live || live.provider !== 'yir' || live.status !== 'processing' || live.refunded !== 0 || live.attempts !== 1
    || live.removed_at !== null || live.expired_at !== null) return 'ineligible' as const
  const created = Date.parse(live.created_at), now = Date.parse(deps.now())
  if (!Number.isFinite(created) || !Number.isFinite(now)) throw new Error('Invalid Yir task time')
  async function fail(code: string, message: string) {
    if (live!.provider_request_id === null) return 'ineligible' as const
    if (await deps.failure.fail({ generationId, expectedRequestId: live!.provider_request_id, code, message, now: deps.now() }))
      await notifyGenerationFinished(deps.notifications, generationId)
    return 'failed' as const
  }
  async function pending() {
    // 心跳不是租约；请求已推进时旧scene快照CAS失败，不续排旧责任。
    if (live!.provider_request_id !== null && await deps.poll.touchPending({ generationId, userId: live!.user_id,
      provider: 'yir', requestId: live!.provider_request_id, attempts: 1, now: deps.now() }))
      await deps.queue.enqueue({ kind: 'poll', generationId }, 20)
    return 'pending' as const
  }
  if ((now - created) / 60_000 > 45) return fail('timeout', 'Generation timed out')
  if (video) {
    const outcome = await runVideoSubmission(deps.video, generationId)
    return outcome === 'pending' ? pending() : outcome
  }
  const scene = await deps.submission.readInitial(generationId)
  if (!scene) return 'legacy' as const
  if (scene.stage !== 'scene' || scene.provider !== 'yir' || scene.retired_at !== null || scene.user_id !== live.user_id) return 'ineligible' as const
  if (scene.phase === 'inflight' || scene.phase === 'unknown') return pending()
  if (scene.phase !== 'accepted' || scene.request_id === null || scene.result_meta === null || scene.accepted_at === null
    || scene.request_id !== live.provider_request_id || scene.result_meta !== live.provider_meta || scene.accepted_at !== live.started_at)
    return 'ineligible' as const
  const file = await deps.store.read(generationId)
  if (file && file.retired_at !== null) return 'ineligible' as const
  if (file?.phase === 'invalid') return 'ineligible' as const
  // 已注册未知无ID先停，不查scene结果或重建Files；原created超时已在上面统一处理。
  if (file?.phase === 'unknown' || file?.phase === 'registering') return pending()
  let status
  try { status = await deps.scene.status(scene.request_id, scene.auth_identity) }
  catch (error) {
    if (error instanceof VideoProviderError && !error.retryable) return fail(error.code, error.message)
    throw error
  }
  if (status.state === 'pending') return pending()
  if (status.state === 'failed') return fail(status.code, status.message)
  const output = status.output, requestId = scene.request_id, identity = scene.auth_identity
  const files = await runSceneFile({ ...deps, async readSceneBytes(id, auth) {
    if (id !== requestId || auth !== identity) throw new Error('Yir scene identity changed during download')
    return deps.scene.downloadSceneBytes(output, auth)
  } }, generationId)
  if (files.kind === 'pending') return pending()
  if (files.kind !== 'ready') return files.kind
  if (scene.continuation_body === null || files.row.file_id === null) throw new Error('Frozen Yir video source is unavailable')
  try {
    const prepared = await deps.video.store.prepare({ generation_id: generationId, plan_id: `${scene.plan_id}:video`,
      user_id: scene.user_id, scene_plan_id: scene.plan_id, scene_request_id: requestId, file_plan_id: files.row.file_plan_id,
      file_id: files.row.file_id, auth_identity: identity, expected_continuation_body: scene.continuation_body,
      actual_scene_cost_cents: status.costCents ?? null, now: deps.now() })
    if (prepared.kind === 'ineligible') return 'ineligible' as const
  } catch (error) {
    // 并发者先冻结费用后，本次不能用较晚账单覆盖；只恢复已经存在的原计划。
    if (!(error instanceof VideoPlanConflict) || !await deps.video.store.readVideo(generationId)) throw error
  }
  const outcome = await runVideoSubmission(deps.video, generationId)
  return outcome === 'pending' ? pending() : outcome
}
