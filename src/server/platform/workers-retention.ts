import { runMediaRetention } from '../media-retention'
import { mediaRetentionInput } from '../retention'
import { createD1MediaRetention } from './database/media-retention'
import { createCloudflareStorage } from './cloudflare-storage'

/** 默认维护与单用户扫除共用持久编排；删除冻结目标成功后才完成责任。 */
export function sweepExpiredMedia(env: Env, options: { now?: number; userId?: string } = {}) {
  const now = options.now ?? Date.now()
  const deps = createD1MediaRetention(env.DB, createCloudflareStorage(env.MEDIA), { userId: options.userId })
  return runMediaRetention(deps, mediaRetentionInput(now))
}
