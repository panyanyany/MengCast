import type { AlertDedupeCapability, NamespaceCacheCapability } from './cache'
import type { ApiRedis } from './redis-api'

/** 分段编码同时屏蔽SCAN通配符，不能跨项目或用途匹配。 */
export function redisCachePrefix(project: string, purpose: 'cache' | 'alerts') {
  return `app:${Buffer.from(project).toString('base64url')}:${purpose}:`
}
function ttl(value: number) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) throw new Error('Invalid Redis cache TTL')
  return value
}

/** 不指定TTL表示持久缓存；显式TTL必须有效，不悄悄改成默认值。 */
export function createRedisCache(redis: ApiRedis, project: string): NamespaceCacheCapability {
  const prefix = redisCachePrefix(project, 'cache')
  const key = (value: string) => prefix + Buffer.from(value).toString('base64url')
  return {
    get: value => redis.run(client => client.get(key(value))),
    put: async (value, body, seconds) => {
      if (seconds === undefined) await redis.run(client => client.set(key(value), body))
      else await redis.run(client => client.set(key(value), body, 'EX', ttl(seconds)))
    },
    delete: async value => { await redis.run(client => client.del(key(value))) },
    async clear() {
      // SCAN是增量遍历，不承诺清除遍历期间新增或持续更新的键。
      let cursor = '0'
      do {
        const page = await redis.run(client => client.scan(cursor, 'MATCH', prefix + '*', 'COUNT', 100))
        cursor = page[0]
        if (page[1].length) await redis.run(client => client.del(...page[1]))
      } while (cursor !== '0')
    },
  }
}

/** 调用方原样提供小时桶key；领取发生于发送前，失败后仍保留标记。 */
export function createRedisAlertDedupe(redis: ApiRedis, project: string): AlertDedupeCapability {
  const prefix = redisCachePrefix(project, 'alerts')
  return { consistency: 'atomic', async claim(key, seconds) {
    const result = await redis.run(client => client.set(prefix + Buffer.from(key).toString('base64url'), '1', 'EX', ttl(seconds), 'NX'))
    return result === 'OK'
  } }
}
