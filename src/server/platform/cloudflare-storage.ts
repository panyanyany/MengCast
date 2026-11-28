import type { OutputWriter } from '../generations/output-download'
import { objectListPage, type HttpStorageCapability, type ObjectListCapability } from './storage'

/** Workers仅在此接触R2句柄；原异常和原始流直接交给调用方。 */
export function createCloudflareStorage(bucket: R2Bucket): HttpStorageCapability & ObjectListCapability {
  return {
    async get(key) {
      const object = await bucket.get(key)
      return object ? { body: object.body, size: object.size,
        contentType: object.httpMetadata?.contentType ?? null } : null
    },
    async getHttp(key, requestHeaders) {
      const object = await bucket.get(key, { range: requestHeaders, onlyIf: requestHeaders })
      if (!object) return null
      const headers = new Headers()
      object.writeHttpMetadata(headers)
      headers.set('etag', object.httpEtag)
      return { body: 'body' in object ? object.body : null, size: object.size, headers,
        range: object.range }
    },
    async put(key, body, contentType) {
      await bucket.put(key, body, { httpMetadata: { contentType } })
    },
    async list({ prefix, cursor, limit }) {
      if (limit !== 90) throw new Error('Invalid object list limit')
      const page = await bucket.list({ prefix, ...(cursor === undefined ? {} : { cursor }), limit })
      return objectListPage(page && Array.isArray(page.objects) ? page.objects.map(object => object?.key) : undefined,
        page?.truncated, page && typeof page === 'object' && 'cursor' in page ? page.cursor : undefined)
    },
    async delete(key) { await bucket.delete(key) },
  }
}

/** R2保留原流和已知长度字节，不能把缓冲字节降为无长度普通流。 */
export function createCloudflareOutputWriter(bucket: R2Bucket): OutputWriter {
  const storage = createCloudflareStorage(bucket)
  return {
    putStream: (key, body) => storage.put(key, body, 'video/mp4'),
    putBytes: async (key, bytes) => { await bucket.put(key, bytes, { httpMetadata: { contentType: 'video/mp4' } }) },
  }
}
