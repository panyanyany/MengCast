import { providerFetch } from './http'
import { VideoProviderError } from './types'
import { createYirJobReader, type YirReadOnlyStatus } from './yir-job-read'

export const MAX_SCENE_BYTES = 64 * 1024 * 1024
export type YirSceneStatus = YirReadOnlyStatus
const mediaTypes = new Set(['image/png', 'image/jpeg', 'image/webp'])
const invalid = (): never => { throw new Error('Invalid Yir scene protocol') }
/** scene复用只读Job协议；原有有界图像下载仍独立保留。 */
export function createYirSceneProvider(config: { YIR_API_KEY?: string }, transport: typeof fetch = providerFetch) {
  const reader = createYirJobReader(config, 'scene', transport)
  const assertIdentity = reader.assertIdentity
  return {
    status: reader.status,
    /** 所有流按实际字节计数64MiB；复用成熟reader/取消步骤，不信声明长度免除计数。 */
    async downloadSceneBytes(output: { url: string; mediaType: string }, identity: string) {
      await assertIdentity(identity)
      if (!mediaTypes.has(output.mediaType)) return invalid()
      let url: URL
      try { url = new URL(output.url) } catch (error) { if (error instanceof TypeError) return invalid(); throw error }
      if (url.protocol !== 'https:' || url.username || url.password || url.hash) return invalid()
      // 沿原scene下载默认follow策略；CDN请求永不附加gateway授权。
      const response = await transport(output.url)
      if (!response.ok) throw new VideoProviderError('yir_scene_download', `download scene failed: HTTP ${response.status}`, true)
      if (!response.body) throw new Error('Yir scene empty body')
      const reject = async (): Promise<never> => { await response.body!.cancel(); return invalid() }
      if (response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== output.mediaType) return reject()
      const header = response.headers.get('content-length'), declared = header === null ? null : Number(header)
      if (declared !== null && (!/^\d+$/.test(header!) || !Number.isSafeInteger(declared) || declared <= 0 || declared > MAX_SCENE_BYTES)) return reject()
      const reader = response.body.getReader(), chunks: Uint8Array[] = []
      let size = 0
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          size += value.byteLength
          if (size > MAX_SCENE_BYTES) { await reader.cancel(); return invalid() }
          chunks.push(value)
        }
      } finally { reader.releaseLock() }
      if (!size || (declared !== null && declared !== size)) return invalid()
      const bytes = new Uint8Array(size)
      let offset = 0
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
      return { bytes, mediaType: output.mediaType }
    },
  }
}
