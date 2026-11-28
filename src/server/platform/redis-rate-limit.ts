import type { RateLimitCapability } from './contracts'
import type { ApiRedis } from './redis-api'

/** 各段独立编码，不能用全局keyPrefix污染共享实例中的队列键。 */
export function redisRateLimitKey(project: string, policy: string, key: string) {
  return `rate:${[project, policy, key].map(encodeURIComponent).join(':')}`
}

/** 单个Lua脚本保证计数与首次TTL不可分割，拒绝请求也不延长窗口。 */
export function createRedisRateLimit(redis: ApiRedis, project: string, policy: string,
  limit: number, windowSeconds: number): RateLimitCapability {
  if (![limit, windowSeconds].every(value => Number.isSafeInteger(value) && value > 0)) {
    throw new Error('Invalid Redis rate limit policy')
  }
  const script = `local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return count`
  return { async limit(key) {
    const count = await redis.run(client => client.eval(script, 1,
      redisRateLimitKey(project, policy, key), windowSeconds))
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) {
      throw new Error('Invalid Redis rate limit result')
    }
    return { success: count <= limit }
  } }
}
