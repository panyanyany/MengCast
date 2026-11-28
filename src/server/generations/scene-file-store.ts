/** Yir Files持久责任；prepared唯一领取，unknown无ID不自动重建，只有ready可准备video。 */
export type SceneFilePhase = 'prepared' | 'registering' | 'unknown' | 'registered' | 'ready' | 'invalid'

/** 本叶仅定义数据合同，不声明未实现的store方法或HTTP资格。 */
export interface SceneFileRow {
  generation_id: string
  file_plan_id: string
  user_id: string
  scene_plan_id: string
  scene_request_id: string
  auth_identity: string
  files_key: string
  file_name: string | null
  media_type: string | null
  byte_length: number | null
  sha256: string | null
  raw_body: string | null
  phase: SceneFilePhase
  claim_token: string | null
  file_id: string | null
  /** 远端Unix秒经边界严格校验转UTC ISO毫秒文本；两库统一返回string，不用PG bigint。 */
  remote_expires_at: string | null
  ready_checked_at: string | null
  /** NULL仅可绑定一次video计划；原子绑定和跨行父资格由后继原生事务负责。 */
  video_plan_id: string | null
  retired_at: string | null
  created_at: string
  updated_at: string
}

export const sceneFilePlanFields = ['generation_id', 'file_plan_id', 'user_id', 'scene_plan_id', 'scene_request_id',
  'auth_identity', 'files_key', 'file_name', 'media_type', 'byte_length', 'sha256', 'raw_body'] as const
export type SceneFilePrepareCommand = Pick<SceneFileRow, typeof sceneFilePlanFields[number]> & {
  expected_continuation_body: string; now: string
}
export interface SceneFileStore {
  authorizeTransfer(command: SceneFileTransferCommand): Promise<{ kind: 'authorized'; row: SceneFileRow } | { kind: 'ineligible' }>
  recordReady(command: SceneFileReadyCommand): Promise<{ kind: 'recorded' | 'existing'; row: SceneFileRow } | { kind: 'ineligible' }>
  recordReceipt(command: SceneFileReceiptCommand): Promise<{ kind: 'recorded' | 'existing' | 'not_matched' }>
  markUnknown(command: SceneFileClaimCommand): Promise<{ kind: 'marked' | 'existing' | 'not_matched' }>
  claim(command: SceneFileClaimCommand): Promise<{ kind: 'claimed'; row: SceneFileRow } | { kind: 'ineligible' }>
  read(generationId: string): Promise<SceneFileRow | null>
  prepare(command: SceneFilePrepareCommand): Promise<{ kind: 'prepared' | 'existing'; row: SceneFileRow } | { kind: 'ineligible' }>
}
export class SceneFilePlanConflict extends Error {
  constructor() { super('Immutable scene file plan conflicts'); this.name = 'SceneFilePlanConflict' }
}
/** JSON只接受普通对象；不把数组或null视作有效配置。 */
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
/** 校验冻结原文与实际下载metadata一致；返回duration供锁内和真实generation核对。 */
export function assertSceneFilePlan(c: SceneFilePrepareCommand): number {
  const invalid = () => new Error('Invalid frozen scene file plan')
  for (const key of ['generation_id', 'file_plan_id', 'user_id', 'scene_plan_id', 'scene_request_id', 'auth_identity', 'now'] as const) {
    if (typeof c[key] !== 'string' || !c[key].trim()) throw invalid()
  }
  if (c.files_key !== `${c.generation_id}:scene-file` || typeof c.file_name !== 'string' || !c.file_name.trim() || typeof c.media_type !== 'string'
    || !['image/png', 'image/jpeg', 'image/webp'].includes(c.media_type)
    || c.byte_length === null || !Number.isSafeInteger(c.byte_length) || c.byte_length < 1 || c.byte_length > 67108864
    || typeof c.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(c.sha256)
    || typeof c.raw_body !== 'string' || typeof c.expected_continuation_body !== 'string') throw invalid()
  const metadata: unknown = JSON.parse(c.raw_body), continuation: unknown = JSON.parse(c.expected_continuation_body)
  if (!object(metadata) || Object.keys(metadata).join(',') !== 'files' || !Array.isArray(metadata.files) || metadata.files.length !== 1) throw invalid()
  const file: unknown = metadata.files[0]
  if (!object(file) || Object.keys(file).sort().join(',') !== 'media_type,name,size'
    || file.name !== c.file_name || file.media_type !== c.media_type || file.size !== c.byte_length) throw invalid()
  if (!object(continuation) || continuation.stage !== 'scene' || continuation.generationId !== c.generation_id
    || typeof continuation.durationSeconds !== 'number' || !Number.isFinite(continuation.durationSeconds) || continuation.durationSeconds <= 0
    || typeof continuation.sourceVideoUrl !== 'string' || !continuation.sourceVideoUrl
    || typeof continuation.webhookUrl !== 'string' || !continuation.webhookUrl
    || (continuation.prompt !== null && typeof continuation.prompt !== 'string') || !object(continuation.video)) throw invalid()
  const video = continuation.video
  if (typeof video.model !== 'string' || !video.model.trim() || typeof video.resolution !== 'string' || !video.resolution.trim()
    || typeof video.prompt !== 'string' || (video.routingOnly !== null && (!Array.isArray(video.routingOnly)
      || video.routingOnly.some(item => typeof item !== 'string' || !item.trim())))) throw invalid()
  return continuation.durationSeconds
}
/** 不可变字段逐字比较；冲突不覆盖原文、来源或credential身份。 */
export function assertSameSceneFilePlan(row: SceneFileRow, c: SceneFilePrepareCommand) {
  if (sceneFilePlanFields.some(field => row[field] !== c[field])) throw new SceneFilePlanConflict()
}

export interface SceneFileClaimCommand {
  generation_id: string; file_plan_id: string; auth_identity: string; claim_token: string; now: string
}
/** token只标识本次唯一注册，不能用于对同token再次授权。 */
export function assertSceneFileClaim(c: SceneFileClaimCommand) {
  if ([c.generation_id, c.file_plan_id, c.auth_identity, c.claim_token, c.now]
    .some(value => typeof value !== 'string' || !value.trim())) throw new Error('Invalid scene file claim')
}

export type SceneFileReceiptCommand = SceneFileClaimCommand & { file_id: string }
export class SceneFileReceiptConflict extends Error {
  constructor() { super('Scene file receipt conflicts'); this.name = 'SceneFileReceiptConflict' }
}
/** 收据校验只识别原注册身份，不要求父来源仍可用，不授HTTP或ready权限。 */
export function assertSceneFileReceipt(c: SceneFileReceiptCommand) {
  assertSceneFileClaim(c)
  if (typeof c.file_id !== 'string' || !c.file_id.trim()) throw new Error('Invalid scene file receipt')
}

export type SceneFileReadyCommand = SceneFileReceiptCommand & {
  remote_status: 'ready'; expires_at: number; checked_at: string
}
export class SceneFileExpiryConflict extends Error {
  constructor() { super('Scene file expiry changed'); this.name = 'SceneFileExpiryConflict' }
}
/** 只接受实际root Unix秒；不猜TTL，不用上传租约代替文件有效期。 */
export function sceneFileReadyExpiry(c: SceneFileReadyCommand): string {
  assertSceneFileReceipt(c)
  const invalid = () => new Error('Invalid scene file ready proof')
  if (c.remote_status !== 'ready' || !Number.isSafeInteger(c.expires_at) || c.expires_at < 0
    || typeof c.checked_at !== 'string' || c.checked_at.length !== 24 || c.now !== c.checked_at) throw invalid()
  const checked = Date.parse(c.checked_at), millis = c.expires_at * 1000
  if (!Number.isFinite(checked) || new Date(checked).toISOString() !== c.checked_at
    || !Number.isSafeInteger(millis) || !Number.isFinite(new Date(millis).valueOf()) || millis <= checked) throw invalid()
  const expiry = new Date(millis).toISOString()
  if (expiry.length !== 24 || Date.parse(expiry) / 1000 !== c.expires_at) throw invalid()
  return expiry
}

/** PUT/complete各自前置核验；不是注册token重授，也不是可复用租约。 */
export type SceneFileTransferCommand = SceneFileReceiptCommand
export function assertSceneFileTransfer(c: SceneFileTransferCommand) {
  assertSceneFileReceipt(c)
  const now = Date.parse(c.now)
  if (c.now.length !== 24 || !Number.isFinite(now) || new Date(now).toISOString() !== c.now) throw new Error('Invalid scene file transfer time')
}
