import { initialSubmissionFields, type GenerationSubmissionRow } from './submission-store'
import { assertSceneFilePlan, sceneFileReadyExpiry, type SceneFileRow } from './scene-file-store'

export interface VideoPrepareCommand {
  generation_id: string; plan_id: string; user_id: string; scene_plan_id: string; scene_request_id: string
  file_plan_id: string; file_id: string; auth_identity: string; expected_continuation_body: string
  actual_scene_cost_cents: number | null; now: string
}
export interface VideoSubmissionStore {
  /** 历史只读不授付费HTTP权；prepared恢复不得重新选费用或读取当前site。 */
  readVideo(id: string): Promise<GenerationSubmissionRow | null>
  startPrepared(command: VideoStartCommand): Promise<{ kind: 'started'; row: GenerationSubmissionRow } | { kind: 'ineligible' }>
  prepare(command: VideoPrepareCommand): Promise<{ kind: 'prepared' | 'existing'; row: GenerationSubmissionRow } | { kind: 'ineligible' }>
}
export const videoPlanFields = [...initialSubmissionFields, 'scene_cost_cents'] as const
export class VideoPlanConflict extends Error {
  constructor() { super('Immutable Yir video plan conflicts'); this.name = 'VideoPlanConflict' }
}
/** 完整identity/time只来自服务端持久责任，实际成本0合法、未知用NULL而非伪0。 */
export function assertVideoPrepare(c: VideoPrepareCommand) {
  for (const field of ['generation_id','plan_id','user_id','scene_plan_id','scene_request_id','file_plan_id','file_id','auth_identity'] as const) {
    if (typeof c[field] !== 'string' || !c[field].trim()) throw new Error('Invalid Yir video preparation')
  }
  const now = Date.parse(c.now)
  if (!Number.isFinite(now) || new Date(now).toISOString() !== c.now || c.now.length !== 24
    || typeof c.expected_continuation_body !== 'string') throw new Error('Invalid Yir video preparation')
  if (c.actual_scene_cost_cents !== null && (!Number.isInteger(c.actual_scene_cost_cents)
    || c.actual_scene_cost_cents < 0 || c.actual_scene_cost_cents > 2147483647)) throw new Error('Invalid Yir scene cost')
}
/** 复用已验Files父配置校验；body只从原continuation和原FileID构造一次，无current site或密钥。 */
export function frozenVideoPlan(c: VideoPrepareCommand, file: SceneFileRow) {
  const duration = assertSceneFilePlan({ ...file, expected_continuation_body: c.expected_continuation_body, now: c.now })
  const stored = JSON.parse(c.expected_continuation_body) as { durationSeconds: number; sourceVideoUrl: string; webhookUrl: string;
    video: { model: string; resolution: string; prompt: string; routingOnly: readonly string[] | null }; costs?: { sceneCents?: unknown; videoCents?: unknown } }
  if (stored.costs !== undefined && (stored.costs === null || typeof stored.costs !== 'object'
    || typeof stored.costs.sceneCents !== 'number' || typeof stored.costs.videoCents !== 'number'
    || !Number.isInteger(stored.costs.sceneCents) || !Number.isInteger(stored.costs.videoCents)
    || stored.costs.sceneCents <= 0 || stored.costs.videoCents <= 0
    || stored.costs.sceneCents + stored.costs.videoCents > 2147483647)) throw new Error('Invalid frozen Yir cost estimates')
  const fallback = stored.costs?.sceneCents
  const sceneCost = c.actual_scene_cost_cents ?? fallback
  if (typeof sceneCost !== 'number' || !Number.isInteger(sceneCost) || sceneCost < 0 || sceneCost > 2147483647
    || (c.actual_scene_cost_cents === null && sceneCost === 0)) throw new Error('Frozen Yir scene cost is unavailable')
  const video = stored.video
  const body: Record<string, unknown> = { model: video.model,
    input: { type: 'reference', prompt: video.prompt, references: [{ role: 'reference_image', file_id: c.file_id },
      { role: 'reference_video', url: stored.sourceVideoUrl }] },
    parameters: { duration, resolution: video.resolution, aspect_ratio: 'auto', generate_audio: false, n: 1 } }
  if (video.routingOnly?.length) body.routing = { only: video.routingOnly }
  if (stored.webhookUrl.startsWith('https://')) body.webhook_url = stored.webhookUrl
  const plan = { generation_id: c.generation_id, stage: 'video' as const, plan_id: c.plan_id, user_id: c.user_id, provider: 'yir' as const,
    schema_version: 1, endpoint: 'https://gateway.yir.ai/v1/videos/generations', raw_body: JSON.stringify(body), auth_identity: c.auth_identity,
    idempotency_key: c.generation_id, continuation_body: null, scene_cost_cents: sceneCost }
  return { plan, duration }
}
/** body/cost均逐字不可变；相同请求重投只能观察existing，不能重选账单费用。 */
export function assertSameVideoPlan(row: GenerationSubmissionRow, plan: ReturnType<typeof frozenVideoPlan>['plan']) {
  if (videoPlanFields.some(field => row[field] !== plan[field])) throw new VideoPlanConflict()
}

/** 每次实际GET ready后的root证明；当前凭据身份须先匹配，历史read不授第二次POST权。 */
export interface VideoStartCommand {
  generation_id: string; plan_id: string; claim_token: string; auth_identity: string
  file_plan_id: string; file_id: string; remote_status: 'ready'; expires_at: number; checked_at: string; now: string
}
/** 复用严格Unix秒→ISO边界；只返回本次expiry和原created_at的45分钟界线。 */
export function videoStartProof(c: VideoStartCommand) {
  if (typeof c.plan_id !== 'string' || !c.plan_id.trim()) throw new Error('Invalid Yir video start')
  return { expiry: sceneFileReadyExpiry(c), cutoff: new Date(Date.parse(c.now) - 45 * 60_000).toISOString() }
}
/** 锁外快照只解析原冻结计划；最终native UPDATE仍需重核完整父链和这些原字节。 */
export function videoStartSnapshot(c: VideoStartCommand, expiry: string,
  video: GenerationSubmissionRow | null, scene: GenerationSubmissionRow | null, file: SceneFileRow | null) {
  if (!video || !scene || !file || video.stage !== 'video' || video.phase !== 'prepared' || video.retired_at !== null
    || video.plan_id !== c.plan_id || video.auth_identity !== c.auth_identity || scene.continuation_body === null
    || file.phase !== 'ready' || file.retired_at !== null || file.file_plan_id !== c.file_plan_id || file.file_id !== c.file_id
    || file.auth_identity !== c.auth_identity || file.video_plan_id !== video.plan_id || file.remote_expires_at !== expiry
    || file.ready_checked_at === null || file.ready_checked_at > c.checked_at) return null
  if (video.scene_cost_cents === null) throw new Error('Frozen Yir scene cost is unavailable')
  const command: VideoPrepareCommand = { generation_id: c.generation_id, plan_id: video.plan_id, user_id: video.user_id,
    scene_plan_id: file.scene_plan_id, scene_request_id: file.scene_request_id, file_plan_id: file.file_plan_id, file_id: c.file_id,
    auth_identity: c.auth_identity, expected_continuation_body: scene.continuation_body, actual_scene_cost_cents: video.scene_cost_cents, now: c.now }
  const frozen = frozenVideoPlan(command, file)
  assertSameVideoPlan(video, frozen.plan)
  return { command, ...frozen }
}
