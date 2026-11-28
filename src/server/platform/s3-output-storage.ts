import { Readable } from 'node:stream'
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3ServiceException, type S3Client } from '@aws-sdk/client-s3'
import type { OutputStorage } from '../generations/output-storage'

/** S3使用原生IfMatch及已知长度；只有404/412表示对象缺失或版本失效。 */
export function createS3OutputStorage(client: S3Client, bucket: string): OutputStorage {
  const stale = (e: unknown) => e instanceof S3ServiceException && [404,412].includes(e.$metadata.httpStatusCode ?? 0)
  return {
    async head(key) {
      try {
        const o = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))
        if (!o.ETag || !Number.isSafeInteger(o.ContentLength)) throw new Error('Invalid S3 output metadata')
        return { size: o.ContentLength!, etag: o.ETag }
      } catch (e) { if (stale(e)) return null; throw e }
    },
    async read(key, etag, range) {
      try {
        const o = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, IfMatch: etag,
          Range: range ? `bytes=${range.offset}-${range.offset+range.length-1}` : undefined }))
        if (!o.Body || !o.ETag || !Number.isSafeInteger(o.ContentLength)) throw new Error('Invalid S3 output body')
        return { size: o.ContentLength!, etag: o.ETag, body: o.Body.transformToWebStream() }
      } catch (e) { if (stale(e)) return null; throw e }
    },
    async replace(key, etag, body, length) {
      try {
        await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, IfMatch: etag, ContentLength: length,
          ContentType: 'video/mp4', Body: Readable.from(body) }))
        return true
      } catch (e) { if (stale(e)) return false; throw e }
    },
  }
}
