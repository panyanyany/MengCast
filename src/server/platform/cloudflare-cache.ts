import type { CacheCapability, AlertDedupeCapability } from './cache'

type KvBinding = {
  get(key: string, options?: { type: 'text'; cacheTtl: number }): Promise<string | null>
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<unknown>
  delete(key: string): Promise<unknown>
}

/** 保留平台原始读写异常，不将故障当缓存未命中。 */
export function createCloudflareCache(kv: KvBinding, options: { readCacheTtl?: number } = {}): CacheCapability {
  return {
    get: key => options.readCacheTtl === undefined ? kv.get(key) : kv.get(key, { type: 'text', cacheTtl: options.readCacheTtl }),
    put: async (key, value, ttlSeconds) => {
      await kv.put(key, value, ttlSeconds === undefined ? undefined : { expirationTtl: ttlSeconds })
    },
    delete: async key => { await kv.delete(key) },
  }
}

/** 独立声明KV最佳努力去重，调用方不得把它当原子锁。 */
export function createBestEffortKvAlertDedupe(kv: KvBinding): AlertDedupeCapability {
  const cache = createCloudflareCache(kv)
  return { consistency: 'best-effort', async claim(key, ttlSeconds) {
    // KV最终一致，两个并发读取仍可能都获准；不能用此能力保护账务或互斥任务。
    if (await cache.get(key) !== null) return false
    await cache.put(key, '1', ttlSeconds)
    return true
  } }
}
