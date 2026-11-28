import { Upload } from '@aws-sdk/lib-storage'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand, ListObjectsV2Command,
  S3ServiceException, type S3Client, type GetObjectCommandOutput } from '@aws-sdk/client-s3'
import { objectListPage, type HttpStorageCapability, type ObjectListCapability, type HttpStoredObject, type HttpStorageRejection } from './storage'

/** SDK解析后的元数据转为普通HTTP字段，不泄露请求或鉴权信息。 */
function metadata(object: GetObjectCommandOutput) {
  const headers = new Headers()
  for (const [key, value] of Object.entries({ 'content-type': object.ContentType, etag: object.ETag,
    'content-encoding': object.ContentEncoding, 'content-language': object.ContentLanguage,
    'content-disposition': object.ContentDisposition, 'cache-control': object.CacheControl,
    'last-modified': object.LastModified?.toUTCString(), expires: object.Expires?.toUTCString() })) {
    if (value !== undefined) headers.set(key, value)
  }
  return headers
}

/** 对象长度是HTTP响应合同的一部分，协议缺失不得伪装零字节。 */
async function objectSize(object: GetObjectCommandOutput) {
  const length = object.ContentLength
  if (length === undefined || !Number.isSafeInteger(length) || length < 0) {
    await object.Body?.transformToWebStream().cancel()
    throw new Error('Invalid S3 Content-Length')
  }
  return length
}

/** 只接受强ETag精确匹配；无法证明日期为强验证器时保守读取完整表示。 */
function matchesIfRange(validator: string, etag: string | null) {
  return /^"[^"]*"$/.test(validator) && validator === etag
}

/** 原生S3能力由宿主持有连接生命周期，不在业务中读取凭据。 */
export function createS3Storage(client: S3Client, bucket: string, uploadTimeoutMs = 300_000): HttpStorageCapability & ObjectListCapability & {
  head(key: string): Promise<{ size: number; headers: Headers } | null>
} {
  /** 只识别对象404；鉴权、协议及网络异常保持原SDK对象和stack。 */
  const missing = (error: unknown) => error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404
  /** 每次请求只解释明确HTTP状态；未知SDK错误保留身份。 */
  async function readHttp(key: string, headers: Headers): Promise<HttpStoredObject | HttpStorageRejection | null> {
    try {
      const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key,
        Range: headers.get('range') ?? undefined, IfMatch: headers.get('if-match') ?? undefined,
        IfNoneMatch: headers.get('if-none-match') ?? undefined,
        IfModifiedSince: headers.has('if-modified-since') ? new Date(headers.get('if-modified-since')!) : undefined,
        IfUnmodifiedSince: headers.has('if-unmodified-since') ? new Date(headers.get('if-unmodified-since')!) : undefined }))
      if (!object.Body) throw new Error('S3 response body missing')
      const range = object.ContentRange?.match(/^bytes (\d+)-(\d+)\/(\d+)$/)
      if ((object.ContentRange || object.$metadata.httpStatusCode === 206) && (!range || Number(range[1]) > Number(range[2]) || Number(range[2]) >= Number(range[3]))) {
        await object.Body.transformToWebStream().cancel(); throw new Error('Invalid S3 Content-Range')
      }
      const size = range ? Number(range[3]) : await objectSize(object)
      return { body: object.Body.transformToWebStream(), headers: metadata(object), size, status: range ? 206 : 200,
        range: range ? { offset: Number(range[1]), length: Number(range[2]) - Number(range[1]) + 1 } : undefined }
    } catch (error) {
      if (missing(error)) return null
      if (error instanceof S3ServiceException && [304, 412, 416].includes(error.$metadata.httpStatusCode ?? 0)) {
        const source = error.$response?.headers ?? {}
        const responseHeaders = new Headers()
        for (const key of ['etag', 'last-modified', 'cache-control']) if (source[key]) responseHeaders.set(key, source[key])
        const status = error.$metadata.httpStatusCode
        if (status === 416) {
          const unsatisfied = source['content-range']?.match(/^bytes \*\/(\d+)$/)
          if (!unsatisfied || !Number.isSafeInteger(Number(unsatisfied[1]))) throw new Error('Invalid S3 unsatisfied Content-Range', { cause: error })
          responseHeaders.set('content-range', source['content-range'])
        }
        if (status === 412 || status === 416) return { body: null, headers: responseHeaders, status }
        return { body: null, size: 0, headers: responseHeaders, status: 304 }
      }
      throw error
    }
  }
  return {
    async head(key) {
      try {
        const object = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))
        return { size: await objectSize(object), headers: metadata(object) }
      } catch (error) { if (missing(error)) return null; throw error }
    },
    async get(key) {
      try {
        const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
        if (!object.Body) throw new Error('S3 response body missing')
        const size = await objectSize(object)
        return { body: object.Body.transformToWebStream(), size,
          contentType: object.ContentType ?? null }
      } catch (error) { if (missing(error)) return null; throw error }
    },
    async getHttp(key, headers) {
      const initial = await readHttp(key, headers)
      const validator = headers.get('if-range')
      if (validator === null || !headers.has('range')) return initial
      const fullHeaders = new Headers(headers)
      fullHeaders.delete('range')
      if (initial?.status === 206 && initial.body !== null && !matchesIfRange(validator, initial.headers.get('etag'))) {
        await initial.body.cancel()
        return readHttp(key, fullHeaders)
      }
      if (initial?.status !== 416) return initial
      // 旧416不能证明新表示也不可满足；完整读取复核后以当前强ETag固定重试。
      const full = await readHttp(key, fullHeaders)
      if (!full || full.body === null || !matchesIfRange(validator, full.headers.get('etag'))) return full
      await full.body.cancel()
      const pinnedHeaders = new Headers(headers)
      pinnedHeaders.set('if-match', full.headers.get('etag')!)
      const pinned = await readHttp(key, pinnedHeaders)
      // 内部固定失败不是用户条件失败；只退回一次完整原条件读取，不无限重试。
      if (pinned?.status === 412) return readHttp(key, fullHeaders)
      if (pinned?.status === 206 && pinned.body !== null && !matchesIfRange(validator, pinned.headers.get('etag'))) {
        await pinned.body.cancel()
        return readHttp(key, fullHeaders)
      }
      return pinned
    },
    async put(key, body, contentType) {
      // SDK按5MiB分块，自动提供每次请求的长度，避免整份视频进入内存。
      const stream = Readable.fromWeb(body as NodeReadableStream<Uint8Array>)
      const controller = new AbortController()
      let uploadId: string | undefined
      // SDK 的 Upload.abort 不会取消实际请求。仅在此上传的 send 接口传递期限。
      const scopedClient = new Proxy(client, {
        get(target, property, receiver) {
          if (property !== 'send') return Reflect.get(target, property, receiver)
          return async (command: Parameters<S3Client['send']>[0]) => {
            const result = await target.send(command, { abortSignal: controller.signal, requestTimeout: uploadTimeoutMs })
            if (command instanceof CreateMultipartUploadCommand && 'UploadId' in result) uploadId = result.UploadId
            if (command instanceof CompleteMultipartUploadCommand) uploadId = undefined
            return result
          }
        },
      })
      // 错误示范：依赖 SDK 自动清理会漏过合并失败，清理异常也可能覆盖主异常。
      const upload = new Upload({ client: scopedClient, params: { Bucket: bucket, Key: key, Body: stream, ContentType: contentType },
        queueSize: 1, leavePartsOnError: true })
      const timer = setTimeout(() => {
        controller.abort()
        stream.destroy(new Error('S3 upload deadline exceeded'))
      }, uploadTimeoutMs)
      try {
        await upload.done()
      } catch (error) {
        clearTimeout(timer)
        stream.destroy()
        // 合并回包丢失时对象可能已提交。取消只处理未完成分段，不推断对象状态。
        if (uploadId) {
          try {
            await client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }),
              { abortSignal: AbortSignal.timeout(3000), requestTimeout: 3000 })
          } catch (cleanupError) {
            console.error('S3 multipart cleanup failed', {
              status: cleanupError instanceof S3ServiceException ? cleanupError.$metadata.httpStatusCode : undefined,
            })
          }
        }
        throw error
      } finally {
        clearTimeout(timer)
        stream.destroy()
      }
    },
    async list({ prefix, cursor, limit }) {
      if (limit !== 90) throw new Error('Invalid object list limit')
      const page = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix,
        ContinuationToken: cursor, MaxKeys: limit }))
      // 无Contents只在明确零对象时合法；数量矛盾不能忽略多余对象或吞成空页。
      const keys = page.Contents?.map(object => object?.Key) ?? (page.KeyCount === 0 ? [] : undefined)
      if (!Number.isInteger(page.KeyCount) || page.KeyCount !== keys?.length) throw new Error('Invalid object list count')
      return objectListPage(keys, page.IsTruncated, page.NextContinuationToken)
    },
    async delete(key) { await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })) },
  }
}
