import type { Style } from '#/config/site'

export interface VideoSubmitInput {
  generationId: string
  // 任务所属风格：prompt、两步走的首帧都跟着风格走
  style: Style
  durationSeconds: number
  imageUrl: string
  sourceVideoUrl: string
  sourceVideoKey: string
  webhookUrl: string
  meta: Record<string, unknown>
}

export interface VideoSubmitResult {
  requestId: string
  meta: Record<string, unknown>
}

export type VideoStatus =
  // next：多步任务进入下一步，jobs.ts 把它写回 provider_request_id / provider_meta，之后轮询新的服务商任务
  | { state: 'pending'; next?: VideoSubmitResult }
  // costCents：服务商返回了已结算的实际费用时带上，否则用 costCents() 估算
  | { state: 'completed'; output: { url: string } | { r2Key: string }; costCents?: number }
  | { state: 'failed'; code: string; message: string; retryable?: boolean }

export interface VideoProvider {
  id: 'fal' | 'yir' | 'nanoapi' | 'mock'
  submit(input: VideoSubmitInput): Promise<VideoSubmitResult>
  status(requestId: string, meta: Record<string, unknown>): Promise<VideoStatus>
  // 出一条成片的估算成本（美分），出片后写入 generations.provider_cost_cents
  // styleId：yir 两步走按风格决定要不要加合成图的费用
  costCents(durationSeconds: number, styleId: string): number
}

// 可重试错误（网络/限流/5xx）：队列会重投；不可重试错误直接失败并退积分
export class VideoProviderError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

/** 首次付费请求冻结为文本；凭据槽及不可逆指纹固定实际身份，不携带密钥。 */
export interface PreparedInitialVideoRequest {
  provider: 'fal' | 'yir' | 'nanoapi'
  stage: 'single' | 'scene'
  schemaVersion: 1
  endpoint: string
  rawBody: string
  authIdentity: string
  idempotencyKey: string | null
  continuationBody: string | null
}
export interface InitialVideoSubmissionProvider {
  prepareInitial(input: VideoSubmitInput): Promise<PreparedInitialVideoRequest>
  executeInitial(plan: PreparedInitialVideoRequest): Promise<VideoSubmitResult>
}

/** 已持久video专用执行输入；不得借首次提交的single/scene资格或重建当前配置。 */
export interface PreparedYirVideoRequest {
  provider: 'yir'; stage: 'video'; schemaVersion: 1
  generationId: string; endpoint: string; rawBody: string; authIdentity: string; idempotencyKey: string
  sceneCostCents: number
}
export interface YirVideoSubmissionProvider {
  executePreparedVideo(plan: PreparedYirVideoRequest): Promise<VideoSubmitResult>
}
