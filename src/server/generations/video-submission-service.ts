import type { VideoSubmissionStore } from './video-submission-store'
import type { SceneFileStore } from './scene-file-store'
import type { VideoSubmissionReceiptStore, VideoSubmissionUnknownStore } from './submission-store'
import type { VideoSubmissionApplicationStore } from './video-submission-application-store'
import type { InitialSubmissionDependencies } from './initial-submission-service'
import type { createYirProvider } from '../video/yir'

export interface VideoSubmissionDependencies extends Pick<InitialSubmissionDependencies, 'enqueuePoll' | 'now' | 'newToken'> {
  store: Pick<VideoSubmissionStore, 'readVideo' | 'startPrepared'>
  files: Pick<SceneFileStore, 'read'>
  provider: Pick<ReturnType<typeof createYirProvider>, 'files' | 'executePreparedVideo'>
  receipt: VideoSubmissionReceiptStore
  unknown: VideoSubmissionUnknownStore
  application: VideoSubmissionApplicationStore
}
/** 唯一start赢家才发video POST；历史unknown不恢复付费，accepted只应用事实及续排。 */
export async function runVideoSubmission(deps: VideoSubmissionDependencies, generationId: string) {
  let row = await deps.store.readVideo(generationId)
  if (!row || row.retired_at !== null) return 'ineligible' as const
  if (row.provider !== 'yir' || row.stage !== 'video') throw new Error('Invalid frozen Yir video plan')
  if (row.phase === 'inflight' || row.phase === 'unknown') return 'pending' as const
  if (row.phase === 'prepared') {
    if (await deps.provider.files.credentialIdentity() !== row.auth_identity)
      throw new Error('Yir credential identity changed; frozen submission requires original credential')
    const file = await deps.files.read(generationId)
    if (!file || file.phase !== 'ready' || file.retired_at !== null || file.video_plan_id !== row.plan_id
      || file.auth_identity !== row.auth_identity || file.file_id === null || file.file_name === null
      || file.media_type === null || file.byte_length === null) return 'ineligible' as const
    // GET后的真实root证明只提交给native完整父链UPDATE；历史read不构成POST授权。
    const remote = await deps.provider.files.get(file.file_id, row.auth_identity,
      { name: file.file_name, mediaType: file.media_type, byteLength: file.byte_length })
    if (remote.status === 'pending_upload' || remote.status === 'processing') return 'pending' as const
    if (remote.status !== 'ready' || remote.expiresAt === null) throw new Error('Yir video file is not ready')
    const now = deps.now(), command = { generation_id: generationId, plan_id: row.plan_id,
      claim_token: deps.newToken(), auth_identity: row.auth_identity, file_plan_id: file.file_plan_id,
      file_id: file.file_id, remote_status: 'ready' as const, expires_at: remote.expiresAt, checked_at: now, now }
    const started = await deps.store.startPrepared(command)
    if (started.kind !== 'started') return 'ineligible' as const
    row = started.row
    let result: Awaited<ReturnType<VideoSubmissionDependencies['provider']['executePreparedVideo']>>
    try {
      if (row.endpoint === null || row.raw_body === null || row.idempotency_key === null || row.scene_cost_cents === null
        || row.schema_version !== 1) throw new Error('Invalid frozen Yir video plan')
      result = await deps.provider.executePreparedVideo({ provider: 'yir', stage: 'video', schemaVersion: 1,
        generationId, endpoint: row.endpoint, rawBody: row.raw_body, authIdentity: row.auth_identity,
        idempotencyKey: row.idempotency_key, sceneCostCents: row.scene_cost_cents })
    } catch (error) {
      try { await deps.unknown.markUnknown({ generation_id: generationId, stage: 'video', plan_id: row.plan_id,
        claim_token: command.claim_token, now: deps.now() }) }
      catch (unknownError) { console.error('Yir video unknown state persistence failed', unknownError) }
      throw error
    }
    // 已知ID先保事实；DB失败保持inflight，不归类网络unknown，不重发原POST。
    const recorded = await deps.receipt.recordReceipt({ generationId, stage: 'video', planId: row.plan_id,
      claimToken: command.claim_token, requestId: result.requestId, resultMeta: JSON.stringify(result.meta), now: deps.now() })
    if (recorded.kind === 'not_matched') return 'ineligible' as const
  }
  if (row.claim_token === null) throw new Error('Missing Yir video receipt claim')
  const applied = await deps.application.applyAccepted({ generationId, planId: row.plan_id, claimToken: row.claim_token, now: deps.now() })
  if (applied.kind === 'not_matched') return 'ineligible' as const
  // 排队失败不撤销accepted或live request；重投只会重走此恢复分支。
  await deps.enqueuePoll(generationId)
  return 'polled' as const
}
