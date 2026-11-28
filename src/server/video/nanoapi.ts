import { providerFetch, providerJson } from './http'
// NanoAPI（可选的第三个视频服务商，VIDEO_PROVIDER=nanoapi）：https://nanoapi.ai/docs
// 照片 + 模板源视频提交给 genjutsu（motion_control：照片里的人做源视频的动作；replace_object：把源视频里的对象换成照片里的），
// 两者都给公开 HTTPS 地址，NanoAPI 提交时各下载一次。
// 创建任务没有幂等键：队列重投或 Worker 中断后重新提交会重复扣费，所以创建前先列出最近的任务做去重。
// jobs.ts 传入的 imageUrl 按任务创建时间签名，同一任务每次相同、不同任务一定不同（见 media.ts 的 signedUploadUrl），
// 配上源视频地址就能认出“这个任务已经提交过”，直接拿回它的 id。
// webhook 只当“该去查一下了”的信号，结果始终用 API key 重新拉取（不验签名）。
import { site } from '#/config/site'
import { cleanSecret, sha256Hex } from '../util'
import type { VideoProvider, VideoStatus, VideoSubmitInput, PreparedInitialVideoRequest, InitialVideoSubmissionProvider } from './types'
import { VideoProviderError } from './types'

const API = 'https://api.nanoapi.ai/v1'
// 去重只看最近 3 小时：签名图片地址 2 小时过期，超过这个时间的任务不会再被重投
const DEDUPE_WINDOW_MS = 3 * 3600 * 1000
const DEDUPE_PAGE_SIZE = 100
const DEDUPE_MAX_PAGES = 5
// 失败后重试可能成功的任务错误类型；其余（content_policy、invalid_media 等）直接失败退积分
const RETRYABLE_TASK_ERRORS = new Set(['generation_failed', 'queue_timeout', 'internal_error'])

interface NanoapiTaskError {
  type?: string
  message?: string
}

interface NanoapiTask {
  id?: string
  status?: string
  input?: { image_urls?: string[]; video_url?: string }
  outputs?: Array<{ url?: string }>
  billing?: { charged?: string }
  error?: NanoapiTaskError | null
}

interface NanoapiEnvelope<T> {
  code?: number
  message?: string
  data?: T
  error?: { type?: string; param?: string; details?: unknown }
  request_id?: string
}

export function createNanoapiProvider(env: { NANOAPI_API_KEY?: string }, transport: typeof fetch = providerFetch): VideoProvider & InitialVideoSubmissionProvider {
  const key = cleanSecret(env.NANOAPI_API_KEY)

  /** 当前凭据身份固定，密钥不入持久计划。 */
  async function credentialIdentity() {
    if (!key) throw new VideoProviderError('provider_not_configured', 'NANOAPI_API_KEY missing', false)
    return `NANOAPI_API_KEY:sha256:${await sha256Hex(key)}`
  }

  /** 唯一原生start赢家使用；准备不查询列表、不调用HTTP。 */
  async function prepareInitial(input: VideoSubmitInput): Promise<PreparedInitialVideoRequest> {
    const { model, mode, resolution } = site.video.nanoapi
    const prompt = input.style.prompt ?? site.video.nanoapi.prompt
    const body: Record<string, unknown> = { model, mode, image_urls: [input.imageUrl], video_url: input.sourceVideoUrl, resolution }
    if (prompt) body.prompt = prompt
    if (input.webhookUrl.startsWith('https://')) body.webhook_url = input.webhookUrl
    return { provider: 'nanoapi', stage: 'single', schemaVersion: 1, endpoint: `${API}/tasks`,
      rawBody: JSON.stringify(body), authIdentity: await credentialIdentity(), idempotencyKey: null, continuationBody: null }
  }

  /** 只发送一次冻结POST；unknown/inflight由持久宿主拦截，不能从列表miss推导重发资格。 */
  async function executeInitial(plan: PreparedInitialVideoRequest) {
    const invalid = () => new Error('Invalid NanoAPI initial submission plan')
    if (plan.provider !== 'nanoapi' || plan.stage !== 'single' || plan.schemaVersion !== 1
      || plan.endpoint !== `${API}/tasks` || plan.idempotencyKey !== null || plan.continuationBody !== null) throw invalid()
    if (plan.authIdentity !== await credentialIdentity()) throw new Error('NanoAPI credential identity changed; frozen submission requires original credential')
    const value: unknown = JSON.parse(plan.rawBody)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
    const body = value as Record<string, unknown>
    if (typeof body.model !== 'string' || !body.model || typeof body.mode !== 'string' || !body.mode
      || typeof body.resolution !== 'string' || !body.resolution || typeof body.video_url !== 'string' || !body.video_url
      || !Array.isArray(body.image_urls) || body.image_urls.length !== 1 || typeof body.image_urls[0] !== 'string' || !body.image_urls[0]
      || (body.prompt !== undefined && typeof body.prompt !== 'string')
      || (body.webhook_url !== undefined && typeof body.webhook_url !== 'string')
      || Object.keys(body).some(name => !['model','mode','resolution','video_url','image_urls','prompt','webhook_url'].includes(name))) throw invalid()
    const response = await transport(plan.endpoint, { method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: plan.rawBody })
    // 网络与JSON原异常保留，未知结果绝不能交旧queued重投路径。
    const envelope = await response.json() as NanoapiEnvelope<NanoapiTask> | null
    if (!response.ok || !envelope || envelope.data === undefined) throw requestError('submit', response, envelope)
    const task = envelope.data
    if (!task || typeof task.id !== 'string' || !task.id.trim()) throw new VideoProviderError('nanoapi_submit_no_id', 'nanoapi submit returned no task id', true)
    return { requestId: task.id, meta: {} }
  }

  // 有 body 用 POST，否则 GET；网络错误可重试
  async function call<T>(stage: string, path: string, body?: unknown) {
    if (!key) throw new VideoProviderError('provider_not_configured', 'NANOAPI_API_KEY missing', false)
    let response: Response
    try {
      response = await transport(`${API}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'unknown'
      throw new VideoProviderError(`nanoapi_${stage}_network`, `nanoapi ${stage} network error: ${reason}`.slice(0, 500), true, { cause: error })
    }
    const envelope = await providerJson<NanoapiEnvelope<T> | null>(response, `nanoapi_${stage}`)
    if (!response.ok || !envelope || envelope.data === undefined) throw requestError(stage, response, envelope)
    return envelope.data
  }

  // 在最近的任务里找已经提交过的同一个任务（不论状态）。列表查不了就抛错，不能盲目创建
  async function findExisting(imageUrl: string, sourceVideoUrl: string) {
    const createdAfter = new Date(Date.now() - DEDUPE_WINDOW_MS).toISOString()
    let startingAfter = ''
    const cursors = new Set<string>()
    // 未穷尽只表示无法确认，不能据此发出可能重复收费的创建请求。
    const incomplete = () => new VideoProviderError('nanoapi_list_incomplete', 'nanoapi task list is incomplete', true)
    for (let page = 0; page < DEDUPE_MAX_PAGES; page++) {
      const query = `created_after=${encodeURIComponent(createdAfter)}&limit=${DEDUPE_PAGE_SIZE}${startingAfter ? `&starting_after=${encodeURIComponent(startingAfter)}` : ''}`
      const list = await call<{ items?: NanoapiTask[]; has_more?: boolean }>('list', `/tasks?${query}`)
      if (!list || !Array.isArray(list.items) || typeof list.has_more !== 'boolean'
        || list.items.some(item => !item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id.trim())) throw incomplete()
      const items = list.items
      const found = items.find((task) => task.id && task.input?.image_urls?.includes(imageUrl) && task.input.video_url === sourceVideoUrl)
      if (found?.id) return found.id
      const last = items[items.length - 1]
      if (list.has_more === false) return null
      if (!last?.id || cursors.has(last.id)) throw incomplete()
      cursors.add(last.id)
      startingAfter = last.id
    }
    throw incomplete()
  }

  return {
    id: 'nanoapi', prepareInitial, executeInitial,
    async submit(input) {
      const existing = await findExisting(input.imageUrl, input.sourceVideoUrl)
      if (existing) return { requestId: existing, meta: {} }
      const { model, mode, resolution } = site.video.nanoapi
      const prompt = input.style.prompt ?? site.video.nanoapi.prompt
      const body: Record<string, unknown> = {
        model,
        mode,
        image_urls: [input.imageUrl],
        video_url: input.sourceVideoUrl,
        resolution,
      }
      if (prompt) body.prompt = prompt
      // NanoAPI 只接受 HTTPS 回调地址；本地 http 开发环境不带，靠轮询
      if (input.webhookUrl.startsWith('https://')) body.webhook_url = input.webhookUrl
      const task = await call<NanoapiTask>('submit', '/tasks', body)
      if (!task.id) throw new VideoProviderError('nanoapi_submit_no_id', 'nanoapi submit returned no task id', true)
      // 创建时就 failed 的任务也返回 id，由 status() 报失败
      return { requestId: task.id, meta: {} }
    },

    async status(requestId): Promise<VideoStatus> {
      const task = await call<NanoapiTask>('status', `/tasks/${encodeURIComponent(requestId)}`)
      if (task.status === 'succeeded') {
        const url = Array.isArray(task.outputs) ? task.outputs[0]?.url : undefined
        // 错误示范：succeeded 缺少输出不能返回 failed，否则下游会错误退款。
        if (typeof url !== 'string' || !url.trim()) throw new Error('Invalid NanoAPI output: missing video URL')
        return { state: 'completed', output: { url }, costCents: chargedCents(task) }
      }
      if (task.status === 'failed') {
        const type = task.error?.type ?? 'failed'
        return {
          state: 'failed',
          code: `nanoapi_${type}`,
          message: `${type}: ${task.error?.message ?? 'nanoapi task failed'}`.slice(0, 500),
          retryable: RETRYABLE_TASK_ERRORS.has(type),
        }
      }
      if (task.status === 'queued' || task.status === 'running') return { state: 'pending' }
      throw new Error('Invalid NanoAPI status')
    },

    costCents: nanoapiCostCents,
  }
}

// 估算：motion_control 计费秒数 = 源视频秒数四舍五入、至少 4 秒；replace_object 向上取整。模板源视频时长固定
export function nanoapiCostCents(durationSeconds: number) {
  const { mode, costCentsPerSecond } = site.video.nanoapi
  const billed = mode === 'replace_object' ? Math.ceil(durationSeconds) : Math.max(4, Math.round(durationSeconds))
  return Math.round(billed * costCentsPerSecond)
}

// billing.charged 是 USD 小数字符串（最多 6 位小数）；先截到 6 位再取整，避免 0.845 * 100 = 84.4999… 少记 1 美分
function chargedCents(task: NanoapiTask) {
  if (task.billing?.charged === undefined) return undefined
  const usd = Number(task.billing.charged)
  return Number.isFinite(usd) ? Math.round(Number((usd * 100).toFixed(6))) : undefined
}

// HTTP 错误体是 { code, message, error: { type, param, details }, request_id }，按 error.type 分支
function requestError(stage: string, response: Response, body: NanoapiEnvelope<unknown> | null) {
  const type = body?.error?.type
  const parts = [`nanoapi ${stage} failed (HTTP ${response.status})`, type, body?.message, body?.request_id ? `request_id=${body.request_id}` : undefined]
  return new VideoProviderError(
    type ? `nanoapi_${type}` : `nanoapi_${stage}_${response.status}`,
    parts.filter(Boolean).join(': ').slice(0, 500),
    response.status === 408 || response.status === 429 || response.status >= 500,
  )
}
