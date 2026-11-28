import { findDuration, findStyle } from '#/config/site'
import { generationUrls, jobToken, signedUploadUrl, templateSourceUrl, type MediaSigningConfiguration } from '../media-signatures'
import type { GenerationRow, UploadRow } from '../domain/rows'
import type { InitialVideoSubmissionProvider, PreparedInitialVideoRequest } from '../video/types'
import { runInitialSubmission, type InitialSubmissionDependencies } from './initial-submission-service'

export type SingleInitialDependencies = Pick<InitialSubmissionDependencies,
  'store' | 'start' | 'receipt' | 'unknown' | 'application' | 'enqueuePoll' | 'now' | 'newToken'> & {
  readGeneration(id: string): Promise<GenerationRow | null>
  readUpload(id: string): Promise<UploadRow | null>
  config: MediaSigningConfiguration
  providerId: PreparedInitialVideoRequest['provider']
  provider: InitialVideoSubmissionProvider
}

/** 单阶段冻结准入；旧持久计划先行，scene/video交独立持久编排。 */
export function createSingleInitialSubmission(deps: SingleInitialDependencies) {
  return createProviderInitialSubmission(deps, 'single')
}

/** 场景与single共用冻结流程；阶段由具体入口固定，不根据迟到状态推断。 */
export function createProviderInitialSubmission(deps: SingleInitialDependencies, stage: 'single' | 'scene') {
  const { config, provider, providerId } = deps
  if (stage === 'scene' && providerId !== 'yir') throw new Error('Scene submission requires Yir')
  const label = { fal: 'Fal', nanoapi: 'NanoAPI', yir: 'Yir' }[providerId]
  return async (generationId: string) => {
    return runInitialSubmission({
      ...deps,
      async prepareCurrent(id) {
        const generation = await deps.readGeneration(id)
        // 先排除legacy/终态事实，再看当前style；不能把旧任务因配置变化误退款。
        if (!generation || generation.provider !== providerId || generation.status !== 'queued'
          || generation.attempts !== 0 || generation.provider_request_id !== null || generation.refunded !== 0
          || generation.removed_at !== null || generation.expired_at !== null) return null
        const duration = findDuration(generation.duration_id), style = findStyle(generation.template_id)
        const source = duration ? style?.sources[duration.id] : undefined
        const upload = await deps.readUpload(generation.upload_id)
        if (!duration || !style || !source || !upload || upload.expired_at) {
          // 预读不证明仍未提交；普通退款允许processing，不能误退竞争实例已付费任务。
          throw new Error(`${label} initial submission input is unavailable; deferred to creation timeout`)
        }
        if (providerId === 'yir' && (stage === 'scene' ? !style.scene : !!style.scene)) return null
        const webhook = new URL(generationUrls(config).api(`/api/webhooks/${providerId}`))
        webhook.searchParams.set('gen', id); webhook.searchParams.set('token', await jobToken(config, id))
        const frozen = await provider.prepareInitial({ generationId: id, style,
          durationSeconds: generation.duration_seconds, imageUrl: await signedUploadUrl(config, upload.id, Date.parse(generation.created_at)),
          sourceVideoUrl: templateSourceUrl(config, source), sourceVideoKey: `templates/${source}`, webhookUrl: webhook.toString(), meta: {} })
        if (frozen.provider !== providerId || frozen.stage !== stage) throw new Error('Invalid single initial preparation')
        return { generation_id: id, user_id: generation.user_id, plan_id: `initial:${id}`, provider: frozen.provider,
          stage: frozen.stage, schema_version: frozen.schemaVersion, endpoint: frozen.endpoint, raw_body: frozen.rawBody,
          auth_identity: frozen.authIdentity, idempotency_key: frozen.idempotencyKey, continuation_body: frozen.continuationBody, now: deps.now() }
      },
      async execute(row) {
        if (row.provider !== providerId || row.stage !== stage || row.schema_version !== 1 || row.endpoint === null || row.raw_body === null) {
          throw new Error(`Invalid stored ${label} initial submission`)
        }
        const result = await provider.executeInitial({ provider: row.provider, stage: row.stage,
          schemaVersion: row.schema_version, endpoint: row.endpoint, rawBody: row.raw_body, authIdentity: row.auth_identity,
          idempotencyKey: row.idempotency_key, continuationBody: row.continuation_body })
        return { requestId: result.requestId, resultMeta: JSON.stringify(result.meta) }
      },

    }, generationId, { provider: providerId, stage })
  }
}
