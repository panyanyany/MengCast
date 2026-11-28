import { providerFetch } from './http'
import { cleanSecret, sha256Hex } from '../util'
import { VideoProviderError } from './types'

const GATEWAY = 'https://gateway.yir.ai/v1/jobs'
export type YirReadOnlyStatus = { state: 'pending' } | { state: 'failed'; code: string; message: string; retryable?: boolean }
  | { state: 'completed'; output: { url: string; mediaType: string }; costCents?: number }
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
/** 缺失账单保持未知；实际零费用必须由明确数字给出，不能经Number(null/空串)产生。 */
function settledCents(billing: unknown, invalid: () => never): number | undefined {
  if (!object(billing) || billing.status !== 'settled') return undefined
  const amount = billing.total_charged_by_yir
  if (amount === null || amount === undefined || (typeof amount === 'string' && !amount.trim())) return undefined
  if (typeof amount !== 'number' && (typeof amount !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(amount.trim()))) return invalid()
  const usd = Number(amount)
  if (!Number.isFinite(usd) || usd < 0) return invalid()
  const cents = Math.round(Number((usd * 100).toFixed(6)))
  if (!Number.isSafeInteger(cents) || cents < 0 || cents > 2147483647) return invalid()
  return cents
}
/** 只复用Yir两类Job的成熟GET/身份/费用协议，不抽象其它供应商。 */
export function createYirJobReader(config: { YIR_API_KEY?: string }, kind: 'scene' | 'video', transport: typeof fetch = providerFetch) {
  const key = cleanSecret(config.YIR_API_KEY)
  const mediaTypes = new Set(kind === 'scene' ? ['image/png', 'image/jpeg', 'image/webp'] : ['video/mp4'])
  const invalid = (): never => { throw new Error(`Invalid Yir ${kind} protocol`) }
  async function assertIdentity(identity: string) {
    if (!key) throw new VideoProviderError('provider_not_configured', 'YIR_API_KEY missing', false)
    if (identity !== `YIR_API_KEY:sha256:${await sha256Hex(key)}`) throw new Error(`Yir ${kind} credential identity changed`)
  }
  /** GET错误正文不回显；协议/网络错误保持原对象，不降为pending。 */
  async function get(path: string): Promise<Record<string, unknown>> {
    const response = await transport(path, { redirect: 'manual', headers: { Authorization: `Bearer ${key}` } })
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel(); throw new Error('Yir redirect refused')
    }
    const data: unknown = await response.json()
    if (!response.ok) throw new VideoProviderError(`yir_${kind}_${response.status}`, `Yir ${kind} HTTP ${response.status}`,
      response.status === 408 || response.status === 429 || response.status >= 500)
    return object(data) ? data : invalid()
  }
  function failure(job: Record<string, unknown>): Extract<YirReadOnlyStatus, { state: 'failed' }> {
    if (job.status === 'cancelled') return { state: 'failed', code: 'yir_cancelled', message: 'yir job cancelled' }
    const error = object(job.error) ? job.error : {}
    // 保留服务商业务代码，不把包含签名URL或凭据的任意远端正文写进日志。
    return { state: 'failed', code: typeof error.code === 'string' ? error.code : 'yir_failed', message: `yir ${kind} job failed`,
      retryable: typeof error.retryable === 'boolean' ? error.retryable : undefined }
  }
  return {
    assertIdentity,
    /** summary完成后才读完整Job；只GET，不接受paid-next或当前site配置。 */
    async status(requestId: string, identity: string): Promise<YirReadOnlyStatus> {
      if (!requestId.trim()) return invalid()
      await assertIdentity(identity)
      const path = `${GATEWAY}/${encodeURIComponent(requestId)}`
      const summary = await get(`${path}/status?wait=0`)
      if (typeof summary.status !== 'string' || !summary.status.trim()) return invalid()
      if (summary.status === 'failed' || summary.status === 'cancelled') return failure(summary)
      if (['queued', 'running', 'delivering'].includes(summary.status)) return { state: 'pending' }
      if (summary.status !== 'succeeded') return invalid()
      const job = await get(path)
      if (job.id !== requestId || job.status !== 'succeeded') return invalid()
      const result = object(job.result) ? job.result : {}
      // 明确过期仍是业务失败；缺失/未知字段属于协议故障，不能触发退款。
      if (result.availability === 'expired') return { state: 'failed', code: `yir_no_${kind}`, message: `yir ${kind} unavailable` }
      if (result.availability !== 'available' || !Array.isArray(result.files)) return invalid()
      const output = result.files.find(file => object(file) && typeof file.url === 'string' && mediaTypes.has(String(file.media_type)))
      if (!object(output) || typeof output.url !== 'string' || typeof output.media_type !== 'string') return invalid()
      let url: URL
      try { url = new URL(output.url) } catch (error) { if (error instanceof TypeError) return invalid(); throw error }
      if (url.protocol !== 'https:' || url.username || url.password || url.hash) return invalid()
      const costCents = settledCents(job.billing, invalid)
      return { state: 'completed', output: { url: output.url, mediaType: output.media_type }, costCents }
    },
  }
}
