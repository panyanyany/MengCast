import { createUpload as upload, type UploadDependencies } from '../uploads'
import { getModerationProvider } from '../moderation'
import { rateLimit } from './workers-http'
import { createD1UploadWriteStore } from './database/d1-upload-write-store'

/** 审核选择保持延迟，先完成原长度和图片校验再读取审核配置。 */
export function createWorkersUploadDependencies(source: Env | UploadDependencies): UploadDependencies {
  const deps: UploadDependencies = 'store' in source ? source : {
    store: createD1UploadWriteStore(source.DB), limit: id => rateLimit(source.UPLOAD_LIMITER, id),
    checkImage: input => getModerationProvider(source).checkImage(input),
    objects: { put: async (key, bytes, contentType) => { await source.MEDIA.put(key, bytes, { httpMetadata: { contentType } }) },
      delete: key => source.MEDIA.delete(key) },
  }
  return deps
}

/** 旧上传调用复用显式装配和公共业务。 */
export function createUpload(source: Env | UploadDependencies, request: Request, userId: string) {
  return upload(createWorkersUploadDependencies(source), request, userId)
}
