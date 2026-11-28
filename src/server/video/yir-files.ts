import { providerFetch } from './http'
import { cleanSecret, sha256Hex } from '../util'
import { VideoProviderError } from './types'

const GATEWAY = 'https://gateway.yir.ai/v1/files'
export interface YirFilesMetadata { name: string; mediaType: string; byteLength: number }
export interface YirFilesRegistration { authIdentity: string; idempotencyKey: string; rawBody: string }
export interface YirFileSnapshot extends YirFilesMetadata {
  id: string
  status: 'pending_upload' | 'processing' | 'ready' | 'failed' | 'expired'
  expiresAt: number | null
  /** 仅本次HTTP内存计划；不得写入SQL、诊断日志或持久continuation。 */
  upload: { expiresAt: number; part: { number: 1; size: number; url: string } } | null
}
export interface YirFilePartUpload {
  fileId: string; authIdentity: string; metadata: YirFilesMetadata; sha256: string
  bytes: Uint8Array<ArrayBuffer>; current: YirFileSnapshot
}
export interface YirFilesProvider {
  putPart(command: YirFilePartUpload): Promise<void>
  complete(fileId: string, identity: string): Promise<void>
  credentialIdentity(): Promise<string>
  register(plan: YirFilesRegistration): Promise<{ fileId: string }>
  get(fileId: string, identity: string, metadata: YirFilesMetadata): Promise<YirFileSnapshot>
}
/** 协议损坏立即诊断，不把任意JSON兜底成pending或ready。 */
function invalid(): never { throw new Error('Invalid Yir Files protocol') }
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function text(value: unknown): value is string { return typeof value === 'string' && !!value.trim() }
/** HTTP边界只接受真实可表达的Unix整数秒，不猜TTL或转换字符串。 */
function unix(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return invalid()
  const millis = value * 1000, date = new Date(millis)
  if (!Number.isSafeInteger(millis) || !Number.isFinite(date.valueOf()) || date.toISOString().length !== 24) return invalid()
  return value
}
function assertMetadata(metadata: YirFilesMetadata) {
  if (!text(metadata.name) || metadata.name.length > 255 || !['image/png', 'image/jpeg', 'image/webp'].includes(metadata.mediaType)
    || !Number.isSafeInteger(metadata.byteLength) || metadata.byteLength < 1 || metadata.byteLength > 67108864) invalid()
}
/** GET必须与持久冻结metadata相同；只返回瞬时URL，不把读取当执行授权。 */
function snapshot(value: unknown, fileId: string, metadata: YirFilesMetadata): YirFileSnapshot {
  if (!object(value) || value.id !== fileId || value.object !== 'file' || value.name !== metadata.name
    || value.media_type !== metadata.mediaType || value.size !== metadata.byteLength) return invalid()
  const status = value.status
  if (status !== 'pending_upload' && status !== 'processing' && status !== 'ready' && status !== 'failed' && status !== 'expired') return invalid()
  const expiresAt = value.expires_at === undefined ? null : unix(value.expires_at)
  if (status === 'ready' && expiresAt === null) return invalid()
  let upload: YirFileSnapshot['upload'] = null
  if (status === 'pending_upload') {
    const plan = value.upload
    if (!object(plan) || plan.type !== 'multipart' || !Array.isArray(plan.parts) || plan.parts.length !== 1) return invalid()
    const part: unknown = plan.parts[0]
    if (!object(part) || part.part_number !== 1 || part.size !== metadata.byteLength || !text(part.url)) return invalid()
    let url: URL
    try { url = new URL(part.url) } catch (error) {
      if (error instanceof TypeError) return invalid() // URL解析错误不携带签名输入。
      throw error
    }
    // 新scene只接受HTTPS签名URL；旧single计划明确拒绝，不采用重新创建建议。
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) return invalid()
    upload = { expiresAt: unix(plan.expires_at), part: { number: 1, size: metadata.byteLength, url: part.url } }
  }
  return { id: fileId, status, ...metadata, expiresAt, upload }
}
/** 普通配置与可注入真实transport；单次请求不重试，持久unknown授权由宿主负责。 */
export function createYirFilesProvider(config: { YIR_API_KEY?: string }, transport: typeof fetch = providerFetch): YirFilesProvider {
  const key = cleanSecret(config.YIR_API_KEY)
  function headers() {
    if (!key) throw new VideoProviderError('provider_not_configured', 'YIR_API_KEY missing', false)
    return { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }
  }
  async function credentialIdentity() { headers(); return `YIR_API_KEY:sha256:${await sha256Hex(key!)}` }
  async function assertIdentity(identity: string) {
    if (identity !== await credentialIdentity()) throw new Error('Yir credential identity changed; frozen Files requires original credential')
  }
  /** 不回显供应商响应、签名地址或凭据；fetch和JSON原异常直接传播。 */
  async function request(url: string, init: RequestInit): Promise<unknown> {
    const response = await transport(url, { ...init, redirect: 'manual' })
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel(); throw new Error('Yir redirect refused')
    }
    const value: unknown = await response.json()
    if (!response.ok) throw new VideoProviderError(`yir_files_${response.status}`, `Yir Files HTTP ${response.status}`,
      response.status === 408 || response.status === 429 || response.status >= 500)
    return value
  }
  return {
    credentialIdentity,
    /** 这里只验证固定字节及瞬时上传计划；父资格由宿主在本次外发前另行原生核验。 */
    async putPart(c) {
      const metadata = { ...c.metadata }
      assertMetadata(metadata)
      if (!(c.bytes instanceof Uint8Array) || c.bytes.byteLength !== metadata.byteLength) return invalid()
      // 私有有界副本在首个await前取得，避免调用者并发改写导致hash与PUT字节不同。
      const bytes = c.bytes.slice()
      await assertIdentity(c.authIdentity)
      const current = c.current, part = current.upload?.part
      if (!text(c.fileId) || current.id !== c.fileId || current.status !== 'pending_upload' || !part
        || current.name !== metadata.name || current.mediaType !== metadata.mediaType || current.byteLength !== metadata.byteLength
        || typeof c.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(c.sha256)
        || await sha256Hex(bytes) !== c.sha256 || part.number !== 1 || part.size !== metadata.byteLength) return invalid()
      const now = Date.now()
      if (!current.upload || unix(current.upload.expiresAt) * 1000 <= now
        || (current.expiresAt !== null && unix(current.expiresAt) * 1000 <= now)) return invalid()
      let url: URL
      try { url = new URL(part.url) } catch (error) {
        if (error instanceof TypeError) return invalid()
        throw error
      }
      if (url.protocol !== 'https:' || url.username || url.password || url.hash) return invalid()
      // 不复用gateway headers，绝不把API key或幂等键送到签名PUT地址。
      const response = await transport(part.url, { method: 'PUT', redirect: 'manual',
        headers: { 'Content-Type': metadata.mediaType }, body: bytes })
      await response.body?.cancel()
      if (!response.ok) throw new VideoProviderError(`yir_files_put_${response.status}`, `Yir Files PUT HTTP ${response.status}`,
        response.status === 408 || response.status === 429 || response.status >= 500)
    },
    /** complete是显式单次请求，不隐式PUT/重建Files；宿主应先重核实际持久资格。 */
    async complete(fileId, identity) {
      if (!text(fileId)) return invalid()
      await assertIdentity(identity)
      await request(`${GATEWAY}/${encodeURIComponent(fileId)}/complete`, { method: 'POST', headers: headers(), body: '{}' })
    },
    async register(plan) {
      await assertIdentity(plan.authIdentity)
      if (!text(plan.idempotencyKey) || plan.idempotencyKey.length > 200 || typeof plan.rawBody !== 'string') return invalid()
      const body: unknown = JSON.parse(plan.rawBody)
      if (!object(body) || Object.keys(body).join(',') !== 'files' || !Array.isArray(body.files) || body.files.length !== 1) return invalid()
      const file: unknown = body.files[0]
      if (!object(file) || Object.keys(file).sort().join(',') !== 'media_type,name,size'
        || typeof file.name !== 'string' || typeof file.media_type !== 'string' || typeof file.size !== 'number') return invalid()
      assertMetadata({ name: file.name, mediaType: file.media_type, byteLength: file.size })
      const result = await request(GATEWAY, { method: 'POST', headers: { ...headers(), 'Idempotency-Key': plan.idempotencyKey }, body: plan.rawBody })
      if (!object(result) || !Array.isArray(result.files) || result.files.length !== 1) return invalid()
      const accepted: unknown = result.files[0]
      if (!object(accepted) || !text(accepted.id)) return invalid()
      // 先交付已知ID供宿主保存receipt；metadata/parts异常由后续GET独立诊断。
      return { fileId: accepted.id }
    },
    async get(fileId, identity, metadata) {
      if (!text(fileId)) return invalid()
      assertMetadata(metadata)
      await assertIdentity(identity)
      return snapshot(await request(`${GATEWAY}/${encodeURIComponent(fileId)}`, { method: 'GET', headers: headers() }), fileId, metadata)
    },
  }
}
