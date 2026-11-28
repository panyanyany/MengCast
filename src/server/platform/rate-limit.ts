import type { RateLimitCapability } from './contracts'
import { ApiError } from '../util'

/** Cloudflare对象只留在适配器；缺失必需能力必须拒绝。 */
export function createCloudflareRateLimit(binding: Pick<RateLimit, 'limit'> | undefined): RateLimitCapability {
  if (!binding) throw new ApiError(503, 'server_misconfigured', 'Missing required rate limiter')
  return { limit: key => binding.limit({ key }) }
}
