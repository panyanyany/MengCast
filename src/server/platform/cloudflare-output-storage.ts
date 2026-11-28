import type { OutputStorage } from '../generations/output-storage'

/** R2已知长度流桥及版本条件留在宿主适配层。 */
export function createR2OutputStorage(bucket: R2Bucket): OutputStorage {
  return {
    async head(key) { const o = await bucket.head(key); return o && { size: o.size, etag: o.etag } },
    async read(key, etag, range) {
      const o = await bucket.get(key, { onlyIf: { etagMatches: etag }, range })
      return o && 'body' in o ? { size: o.size, etag: o.etag, body: o.body } : null
    },
    async replace(key, etag, body, length) {
      const bridge = new FixedLengthStream(length)
      const controller = new AbortController()
      const copying = body.pipeTo(bridge.writable, { signal: controller.signal })
      // 条件失败时R2可能不消费流，必须取消生产端，否则等待背压会一直挂起。
      const writing = bucket.put(key, bridge.readable, { httpMetadata: { contentType: 'video/mp4' }, onlyIf: { etagMatches: etag } })
        .then(result => { if (result === null) controller.abort(); return result }, error => { controller.abort(); throw error })
      const [written, copied] = await Promise.allSettled([writing, copying])
      if (written.status === 'rejected') throw written.reason
      if (written.value === null) return false
      if (copied.status === 'rejected') throw copied.reason
      return true
    },
  }
}
