import type { Locale } from '#/config/site'
import type { UploadRow } from '../domain/rows'

/** HTTP预检仅尽早拒绝；最终资格、额度和扣费由原子准入再次验证。 */
export interface GenerationCreatePreflightStore {
  findOwnedUpload(id: string, userId: string): Promise<UploadRow | null>
  countActive(userId: string): Promise<number>
  countSince(utcDayStart: string): Promise<number>
  // 调用方只传已校验且变化的语言；保持创建前独立写入的既有语义。
  rememberLocale(userId: string, locale: Locale): Promise<void>
}
