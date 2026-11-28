import { site } from '#/config/site'
import type { UploadWriteStore, UploadReserveResult, UploadActivateResult } from './upload-write-store'
import type { ModerationInput, ModerationVerdict } from './moderation'
import { sniffImageType } from './image-type'
import { ApiError, createId, nowIso, sha256Hex } from './util'

/** 完整上传能力；HTTP负责可信会话，存储只接受审核后可信元数据。 */
export interface UploadDependencies {
  store: UploadWriteStore
  limit(userId: string): Promise<void>
  checkImage(input: ModerationInput): Promise<ModerationVerdict>
  objects: { put(key: string,bytes: Uint8Array,contentType: string): Promise<void>; delete(key: string): Promise<void> }
}
/** 只转换明确领域拒绝；未知数据库异常保持原对象和堆栈。 */
function assertWritable(result: UploadReserveResult | UploadActivateResult) {
  if (result === 'account_disabled') throw new ApiError(403,'account_disabled')
  if (result === 'content_blocked') throw new ApiError(422,'content_rejected')
  if (result === 'invalid_upload') throw new ApiError(400,'invalid_upload')
}
/** 原校验/审核后先预约，再写对象并激活；只有ready资格才能返回上传成功。 */
export async function createUpload(deps: UploadDependencies,request: Request,userId: string) {
  await deps.limit(userId)
  // 缺少长度会让formData无界读入内存，沿原政策在读取请求体之前拒绝。
  const header = request.headers.get('content-length')
  if (!header || !/^\d+$/.test(header)) throw new ApiError(411,'length_required')
  if (Number(header) > site.upload.maxBytes+64*1024) throw new ApiError(413,'file_too_large')
  const form = await request.formData().catch(() => null), file = form?.get('file')
  if (!file || typeof file === 'string') throw new ApiError(400,'missing_file')
  if (file.size > site.upload.maxBytes) throw new ApiError(413,'file_too_large')
  const bytes = new Uint8Array(await file.arrayBuffer()), contentType = sniffImageType(bytes)
  if (!contentType || !(site.upload.contentTypes as readonly string[]).includes(contentType)) throw new ApiError(415,'unsupported_file_type')
  const hash = await sha256Hex(bytes)
  if (await deps.store.isBlocked(hash)) throw new ApiError(422,'content_rejected')
  const mockOutcome = form?.get('mockOutcome')
  const verdict = await deps.checkImage({ bytes,contentType,mockOutcome: typeof mockOutcome === 'string' ? mockOutcome : null })
  if (!verdict.allowed) { console.warn('upload rejected by moderation',userId,verdict.reason); throw new ApiError(422,'content_rejected') }
  const id = createId('upl'), key = `uploads/${userId}/${id}`
  assertWritable(await deps.store.reserve({ id,userId,r2Key: key,contentType,sizeBytes: bytes.length,sha256: hash,createdAt: nowIso() }))
  try {
    await deps.objects.put(key,bytes,contentType)
    assertWritable(await deps.store.activate({ id,userId }))
    return { id,contentType,size: bytes.length }
  } catch (error) {
    // 对象无法随数据库回滚；补删不删除预约行，失败保留元数据供后续恢复。
    try { await deps.objects.delete(key) } catch (cleanupError) { console.error('upload cleanup failed',id,cleanupError) }
    throw error
  }
}
