import { site } from '#/config/site'
import type { MediaRetentionInput } from './media-retention'

const DAY_MS = 86400_000
/** 双环境共用当前站点天数和毫秒时钟；零天关闭新认领，不关闭既有责任恢复。 */
export function mediaRetentionInput(now: number): MediaRetentionInput {
  const cutoff = (days: number) => days > 0 ? new Date(now - days * DAY_MS).toISOString() : null
  return { now: new Date(now).toISOString(), uploadBefore: cutoff(site.retention.uploadDays),
    outputBefore: cutoff(site.retention.outputDays) }
}

// 成片的可下载截止时间；未成功、已过期或不自动删除时为 null
export function outputExpiresAt(completedAt: string | null) {
  if (!completedAt || site.retention.outputDays <= 0) return null
  return new Date(Date.parse(completedAt) + site.retention.outputDays * DAY_MS).toISOString()
}
