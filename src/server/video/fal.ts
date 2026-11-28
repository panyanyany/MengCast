import { providerFetch, providerJson } from './http'
// fal.ai queue API：https://docs.fal.ai/model-apis/model-endpoints/queue
// 提交后保存返回的 status_url / response_url（带子路径的模型不能自己拼 URL）。
// webhook 只当“该去查一下了”的信号，结果始终用 API key 重新拉取。
import { site } from '#/config/site'
import { cleanSecret, sha256Hex } from '../util'
import type { VideoProvider, VideoStatus, VideoSubmitInput, PreparedInitialVideoRequest, InitialVideoSubmissionProvider } from './types'
import { VideoProviderError } from './types'

export function createFalProvider(env: { FAL_KEY?: string }, transport: typeof fetch = providerFetch): VideoProvider & InitialVideoSubmissionProvider {
  const key = cleanSecret(env.FAL_KEY)
  const headers = () => {
    if (!key) throw new VideoProviderError('provider_not_configured', 'FAL_KEY missing', false)
    return { Authorization: `Key ${key}`, 'Content-Type': 'application/json' }
  }

  /** 凭据只以槽名和不可逆指纹入计划；轮换后不得自动换账号恢复付费提交。 */
  async function credentialIdentity() {
    headers()
    return `FAL_KEY:sha256:${await sha256Hex(key!)}`
  }

  /** 冻结最终请求字节及当前凭据身份，不调用外部HTTP。 */
  async function prepareInitial(input: VideoSubmitInput): Promise<PreparedInitialVideoRequest> {
    const url = new URL(`https://queue.fal.run/${site.video.falModel}`)
    url.searchParams.set('fal_webhook', input.webhookUrl)
    return { provider: 'fal', stage: 'single', schemaVersion: 1, endpoint: url.toString(),
      rawBody: JSON.stringify({ video_url: input.sourceVideoUrl, image_url: input.imageUrl, resolution: site.video.resolution }),
      authIdentity: await credentialIdentity(), idempotencyKey: null, continuationBody: null }
  }

  /** 验证冻结计划的发送边界，禁止向任意来源泄露凭据；正文绝不重新序列化。 */
  async function executeInitial(plan: PreparedInitialVideoRequest) {
    const invalid = () => new Error('Invalid Fal initial submission plan')
    if (plan.provider !== 'fal' || plan.stage !== 'single' || plan.schemaVersion !== 1
      || plan.idempotencyKey !== null || plan.continuationBody !== null) throw invalid()
    if (plan.authIdentity !== await credentialIdentity()) throw new Error('Fal credential identity changed; frozen submission requires original credential')
    const url = new URL(plan.endpoint)
    if (url.protocol !== 'https:' || url.hostname !== 'queue.fal.run' || url.port || url.username || url.password || url.hash
      || url.pathname === '/' || url.pathname.includes('//') || !url.searchParams.get('fal_webhook')
      || [...url.searchParams.keys()].some(name => name !== 'fal_webhook') || url.searchParams.getAll('fal_webhook').length !== 1) throw invalid()
    const frozen: unknown = JSON.parse(plan.rawBody)
    if (!frozen || typeof frozen !== 'object' || Array.isArray(frozen)
      || Object.keys(frozen).sort().join(',') !== 'image_url,resolution,video_url'
      || Object.values(frozen).some(value => typeof value !== 'string' || !value)) throw invalid()
    const response = await transport(plan.endpoint, { method: 'POST', headers: headers(), body: plan.rawBody })
    // 网络与解析异常保持原对象和堆栈，宿主不能据此判定远端没有接受请求。
    const body: unknown = await response.json()
    if (!response.ok || !body || typeof body !== 'object'
      || !('request_id' in body) || typeof body.request_id !== 'string' || !body.request_id
      || !('status_url' in body) || typeof body.status_url !== 'string' || !body.status_url
      || !('response_url' in body) || typeof body.response_url !== 'string' || !body.response_url) {
      throw new VideoProviderError(`fal_submit_${response.status}`, 'fal submit returned no valid receipt', isRetryableStatus(response.status))
    }
    return { requestId: body.request_id, meta: { statusUrl: body.status_url, responseUrl: body.response_url } }
  }

  return {
    id: 'fal', prepareInitial, executeInitial,
    // 默认生产submit立即复用准备与执行，不保留第二套请求体构造。
    submit: async input => executeInitial(await prepareInitial(input)),

    async status(_requestId, meta): Promise<VideoStatus> {
      const { statusUrl, responseUrl } = meta
      // 本地收据损坏不是服务商失败，不能用 String(object) 兜底后请求或退款。
      if (typeof statusUrl !== 'string' || !statusUrl.trim()
        || typeof responseUrl !== 'string' || !responseUrl.trim()) throw new Error('Invalid Fal metadata')
      const statusResponse = await transport(statusUrl, { headers: headers() })
      if (!statusResponse.ok) {
        throw new VideoProviderError(`fal_status_${statusResponse.status}`, 'fal status failed', isRetryableStatus(statusResponse.status))
      }
      const status = (await statusResponse.json()) as { status?: string; error?: string; error_type?: string }
      if (status.status === 'IN_QUEUE' || status.status === 'IN_PROGRESS') return { state: 'pending' }
      if (status.status !== 'COMPLETED') throw new Error('Invalid Fal status')
      if (status.error) {
        return { state: 'failed', code: status.error_type ?? 'fal_error', message: status.error.slice(0, 500) }
      }
      const resultResponse = await transport(responseUrl, { headers: headers() })
      // 错误示范：catch(() => null)会把损坏JSON当成无成片并触发退款。
      const result = await providerJson<{
        video?: { url?: string }
        detail?: unknown
      } | null>(resultResponse, 'fal_result')
      if (!resultResponse.ok) {
        if (isRetryableStatus(resultResponse.status)) {
          throw new VideoProviderError(`fal_result_${resultResponse.status}`, 'fal result fetch failed', true)
        }
        return {
          state: 'failed',
          code: `fal_result_${resultResponse.status}`,
          message: JSON.stringify(result?.detail ?? result).slice(0, 500),
        }
      }
      // HTTP 成功不等于业务失败证明；缺少输出属于协议故障，保留任务供后续核对。
      if (typeof result?.video?.url !== 'string' || !result.video.url.trim()) throw new Error('Invalid Fal result: missing video output')
      return { state: 'completed', output: { url: result.video.url } }
    },

    costCents: falCostCents,
  }
}

// 计费帧数 = 时长 × 帧率，每 16 帧算 1 个视频秒
export function falCostCents(durationSeconds: number) {
  const { costCentsPerVideoSecond, sourceFps } = site.video
  return Math.round(((durationSeconds * sourceFps) / 16) * costCentsPerVideoSecond)
}

function isRetryableStatus(status: number) {
  return status === 408 || status === 429 || status >= 500
}
