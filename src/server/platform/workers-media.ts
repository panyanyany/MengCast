import { createCloudflareStorage } from './cloudflare-storage'
import { serveStoredObject } from '../media'

// Workers兼容桥：现有调用方保留签名，HTTP行为由共用流响应实现。
export async function serveR2Object(
  bucket: R2Bucket,
  key: string,
  request: Request,
  options: { cacheControl: string; downloadName?: string },
) {
  return serveStoredObject(createCloudflareStorage(bucket), key, request, options)
}

