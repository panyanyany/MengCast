import type { MediaCleanupOperationRow } from './media-cleanup-store'
import type { StorageCapability } from './platform/contracts'
import { sha256Hex } from './util'

/** 只沿冻结来源在事务外准备hash；NULL才未知，不借当前行或写回上传。 */
export async function prepareMediaCleanupHash(operation: MediaCleanupOperationRow,
  objects: Pick<StorageCapability, 'get'>): Promise<string | null> {
  if (operation.sha256 !== null) return operation.sha256
  if (operation.source_r2_key === null || operation.source_upload_expired_at !== null) return null
  const object = await objects.get(operation.source_r2_key)
  if (object === null) return null
  // 读取真实字节流；空对象有摘要，未知get/流错误保留原对象和堆栈向上传播。
  const bytes = new Uint8Array(await new Response(object.body).arrayBuffer())
  return sha256Hex(bytes)
}
