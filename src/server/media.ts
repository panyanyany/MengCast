import type { HttpStorageCapability } from './platform/storage'
export { signedUploadUrl, verifyUploadSignature, jobToken, templateSourceUrl } from './media-signatures'

/** 原样传递范围与条件信息；正文不缓冲，取消直接传至存储流。 */
export async function serveStoredObject(
  storage: Pick<HttpStorageCapability, 'getHttp'>,
  key: string,
  request: Request,
  options: { cacheControl: string; downloadName?: string },
) {
  const object = await storage.getHttp(key, request.headers)
  if (!object) return new Response('Not found', { status: 404 })

  const headers = new Headers(object.headers)
  headers.set('accept-ranges', 'bytes')
  headers.set('cache-control', options.cacheControl)
  if (options.downloadName) headers.set('content-disposition', `attachment; filename="${options.downloadName}"`)

  // 显式S3拒绝先于旧Workers的空正文304规则；错误响应不套用对象长度。
  if (object.status === 412 || object.status === 416) return new Response(null, { status: object.status, headers })

  // 保留既有onlyIf无正文即304的语义，条件分类另由真实运行时证据推进。
  if (object.body === null) return new Response(null, { status: 304, headers })

  const range = object.range
  const isHead = request.method === 'HEAD'
  // HEAD不消费对象；显式取消已获取的流，释放上游连接。
  if (isHead) await object.body.cancel()
  if (range && request.headers.has('range')) {
    const offset = range.offset ?? (range.suffix !== undefined ? object.size - range.suffix : 0)
    const length = range.length ?? object.size - offset
    headers.set('content-range', `bytes ${offset}-${offset + length - 1}/${object.size}`)
    headers.set('content-length', String(length))
    return new Response(isHead ? null : object.body, { status: 206, headers })
  }
  headers.set('content-length', String(object.size))
  return new Response(isHead ? null : object.body, { status: 200, headers })
}

export { sniffImageType } from './image-type'
