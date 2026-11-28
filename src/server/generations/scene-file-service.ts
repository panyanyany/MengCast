import type { GenerationPollStore } from './poll-store'
import type { InitialSubmissionStore } from './submission-store'
import type { SceneFileStore, SceneFileRow } from './scene-file-store'
import type { GenerationFailureStore } from './failure-store'
import { notifyGenerationFinished, type NotificationDependencies } from '../notifications'
import type { YirFilesProvider, YirFileSnapshot } from '../video/yir-files'
import { sha256Hex } from '../util'

export interface SceneFileDependencies {
  poll: Pick<GenerationPollStore, 'read'>
  submission: Pick<InitialSubmissionStore, 'readInitial'>
  store: SceneFileStore
  provider: YirFilesProvider
  failure: GenerationFailureStore
  notifications: NotificationDependencies
  /** 调用方只读原scene结果/同源bytes；不得委托旧含paid-next的status(scene)。 */
  readSceneBytes(requestId: string, authIdentity: string): Promise<{ bytes: Uint8Array<ArrayBuffer>; mediaType: string }>
  now(): string
  newToken(): string
}
type Outcome = { kind: 'ready'; row: SceneFileRow } | { kind: 'pending' | 'ineligible' | 'failed' }
/** 只从完整持久metadata构造HTTP输入，不回读当前site或任意新style。 */
function metadata(row: SceneFileRow) {
  if (row.file_name === null || row.media_type === null || row.byte_length === null || row.sha256 === null) throw new Error('Scene file metadata is unavailable')
  return { name: row.file_name, mediaType: row.media_type, byteLength: row.byte_length }
}
/** Files各阶段只执行已有持久责任；外发不持SQL锁，不把历史read当许可。 */
export async function runSceneFile(deps: SceneFileDependencies, generationId: string): Promise<Outcome> {
  const generation = await deps.poll.read(generationId), scene = await deps.submission.readInitial(generationId)
  if (!generation || !scene || generation.provider !== 'yir' || generation.status !== 'processing'
    || generation.refunded !== 0 || generation.attempts !== 1 || generation.removed_at !== null || generation.expired_at !== null
    || scene.provider !== 'yir' || scene.stage !== 'scene' || scene.phase !== 'accepted' || scene.retired_at !== null
    || scene.user_id !== generation.user_id || scene.request_id === null || scene.result_meta === null || scene.accepted_at === null
    || generation.provider_request_id !== scene.request_id || generation.provider_meta !== scene.result_meta || generation.started_at !== scene.accepted_at) return { kind: 'ineligible' }
  const requestId = scene.request_id, authIdentity = scene.auth_identity
  const created = Date.parse(generation.created_at)
  function timedOut() {
    const now = Date.parse(deps.now())
    if (!Number.isFinite(now) || !Number.isFinite(created)) throw new Error('Invalid scene task time')
    return (now - created) / 60_000 > 45
  }
  /** 所有失败复用原请求条件退款；只有真实赢家发送原完整通知。 */
  async function fail(code: string, message: string): Promise<Outcome> {
    if (await deps.failure.fail({ generationId, code, message, expectedRequestId: requestId, now: deps.now() })) {
      await notifyGenerationFinished(deps.notifications, generationId)
    }
    return { kind: 'failed' }
  }
  if (timedOut()) return fail('timeout', 'Generation timed out')
  let row = await deps.store.read(generationId)
  if (row && row.retired_at !== null) return { kind: 'ineligible' }
  // 已领取但无收据不能重新创建计划或注册；不依赖供应商幂等保存时限猜测。
  if (row && (row.phase === 'registering' || row.phase === 'unknown')) return { kind: 'pending' }
  if (row?.phase === 'invalid') return { kind: 'ineligible' }
  let source: Awaited<ReturnType<SceneFileDependencies['readSceneBytes']>> | undefined
  async function bytes() {
    if (await deps.provider.credentialIdentity() !== authIdentity) throw new Error('Yir scene credential identity changed')
    source ??= await deps.readSceneBytes(requestId, authIdentity)
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(source.mediaType) || !source.bytes.byteLength || source.bytes.byteLength > 67108864) throw new Error('Invalid bounded scene bytes')
    return source
  }
  if (!row) {
    const downloaded = await bytes(), extension = downloaded.mediaType === 'image/png' ? 'png' : downloaded.mediaType === 'image/webp' ? 'webp' : 'jpg'
    const name = `scene-${generationId}.${extension}`
    if (scene.continuation_body === null) throw new Error('Scene continuation is unavailable')
    const prepared = await deps.store.prepare({ generation_id: generationId, file_plan_id: `${scene.plan_id}:scene-file`,
      user_id: generation.user_id, scene_plan_id: scene.plan_id, scene_request_id: requestId, auth_identity: scene.auth_identity,
      files_key: `${generationId}:scene-file`, file_name: name, media_type: downloaded.mediaType, byte_length: downloaded.bytes.byteLength,
      sha256: await sha256Hex(downloaded.bytes), raw_body: JSON.stringify({ files: [{ name, media_type: downloaded.mediaType, size: downloaded.bytes.byteLength }] }),
      expected_continuation_body: scene.continuation_body, now: deps.now() })
    if (prepared.kind === 'ineligible') return { kind: 'ineligible' }
    row = prepared.row
  }
  if (row.phase === 'prepared') {
    if (timedOut()) return fail('timeout', 'Generation timed out')
    const claimed = await deps.store.claim({ generation_id: generationId, file_plan_id: row.file_plan_id,
      auth_identity: row.auth_identity, claim_token: deps.newToken(), now: deps.now() })
    if (claimed.kind !== 'claimed') return { kind: 'ineligible' }
    row = claimed.row
    if (row.raw_body === null) throw new Error('Frozen Files body is unavailable')
    let receipt: { fileId: string }
    try { receipt = await deps.provider.register({ authIdentity: row.auth_identity, idempotencyKey: row.files_key, rawBody: row.raw_body }) }
    catch (error) {
      try { await deps.store.markUnknown({ generation_id: generationId, file_plan_id: row.file_plan_id,
        auth_identity: row.auth_identity, claim_token: row.claim_token!, now: deps.now() }) }
      catch (unknownError) { console.error('Scene Files unknown state persistence failed', unknownError) }
      throw error
    }
    const recorded = await deps.store.recordReceipt({ generation_id: generationId, file_plan_id: row.file_plan_id,
      auth_identity: row.auth_identity, claim_token: row.claim_token!, file_id: receipt.fileId, now: deps.now() })
    if (recorded.kind === 'not_matched') return { kind: 'ineligible' }
    row = await deps.store.read(generationId)
  }
  if (!row || row.retired_at !== null || row.phase === 'invalid' || row.file_id === null || row.claim_token === null) return { kind: 'ineligible' }
  const identity = { generation_id: generationId, file_plan_id: row.file_plan_id, auth_identity: row.auth_identity,
    claim_token: row.claim_token, file_id: row.file_id }
  const meta = metadata(row)
  async function finish(current: YirFileSnapshot): Promise<Outcome> {
    if (timedOut()) return fail('timeout', 'Generation timed out')
    if (current.status === 'failed' || current.status === 'expired') return fail(`yir_file_${current.status}`, `Yir scene file ${current.status}`)
    if (current.status !== 'ready' || current.expiresAt === null) return { kind: 'pending' }
    const now = deps.now(), ready = await deps.store.recordReady({ ...identity, now, checked_at: now, remote_status: 'ready', expires_at: current.expiresAt })
    return ready.kind === 'ineligible' ? { kind: 'ineligible' } : { kind: 'ready', row: ready.row }
  }
  if (timedOut()) return fail('timeout', 'Generation timed out')
  const current = await deps.provider.get(identity.file_id, identity.auth_identity, meta)
  if (current.status !== 'pending_upload') return finish(current)
  const downloaded = await bytes()
  if (downloaded.mediaType !== meta.mediaType || downloaded.bytes.byteLength !== meta.byteLength || await sha256Hex(downloaded.bytes) !== row.sha256) throw new Error('Frozen scene bytes changed')
  if (timedOut()) return fail('timeout', 'Generation timed out')
  const authorized = await deps.store.authorizeTransfer({ ...identity, now: deps.now() })
  if (authorized.kind !== 'authorized') return { kind: 'ineligible' }
  await deps.provider.putPart({ fileId: identity.file_id, authIdentity: identity.auth_identity, metadata: meta,
    sha256: row.sha256!, bytes: downloaded.bytes, current })
  if (timedOut()) return fail('timeout', 'Generation timed out')
  if ((await deps.store.authorizeTransfer({ ...identity, now: deps.now() })).kind !== 'authorized') return { kind: 'ineligible' }
  await deps.provider.complete(identity.file_id, identity.auth_identity)
  return finish(await deps.provider.get(identity.file_id, identity.auth_identity, meta))
}
