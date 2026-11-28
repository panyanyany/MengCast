/** 审核完成后提供可信元数据；预约先于对象写入，媒体副作用不属于此存储。 */
export interface UploadReserveCommand {
  id: string
  userId: string
  r2Key: string
  contentType: string
  sizeBytes: number
  sha256: string
  createdAt: string
}
export interface UploadActivateCommand { id: string; userId: string }
export type UploadReserveResult = 'reserved' | 'account_disabled' | 'content_blocked'
export type UploadActivateResult = 'ready' | 'account_disabled' | 'invalid_upload' | 'content_blocked'
/** 预约和激活均原子复核资格；普通阻断预检不能代替写入时的复核。 */
export interface UploadWriteStore {
  reserve(command: UploadReserveCommand): Promise<UploadReserveResult>
  activate(command: UploadActivateCommand): Promise<UploadActivateResult>
  isBlocked(sha256: string): Promise<boolean>
}
