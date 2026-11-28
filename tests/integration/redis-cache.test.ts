import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { integrationTargets } from '../../vitest.integration.config'
import { createApiRedis, RedisUnavailableError, type ApiRedis } from '../../src/server/platform/redis-api'
import { createRedisAlertDedupe, createRedisCache, redisCachePrefix } from '../../src/server/platform/redis-cache'

/** 真实双连接验证原子去重；只删除自己的随机用途键。 */
it('相同小时桶并发仅一领取，TTL后再次领取，小时桶与项目独立', async () => {
  const a = createApiRedis(integrationTargets(process.env).redisUrl)
  const b = createApiRedis(integrationTargets(process.env).redisUrl)
  const project = `alerts:${randomUUID()}`, hour = 'provider-down:2026-10-29T12'
  const markers = [hour, hour+'next'].map(key => redisCachePrefix(project, 'alerts') + Buffer.from(key).toString('base64url'))
  markers.push(redisCachePrefix(project + ':other', 'alerts') + Buffer.from(hour).toString('base64url'))
  const dedupe = [a, b].map(redis => createRedisAlertDedupe(redis, project))
  try {
    const results = await Promise.all(Array.from({ length: 24 }, (_, i) => dedupe[i % 2]!.claim(hour, 1)))
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(dedupe[0]!.consistency).toBe('atomic')
    const ttl = await a.run(client => client.pttl(markers[0]!))
    expect(ttl).toBeGreaterThan(0); expect(ttl).toBeLessThanOrEqual(1000)
    expect(await dedupe[1]!.claim(hour+'next', 1)).toBe(true)
    expect(await createRedisAlertDedupe(b, project + ':other').claim(hour, 1)).toBe(true)
    await new Promise(resolve => setTimeout(resolve, ttl + 30))
    expect(await dedupe[0]!.claim(hour, 1)).toBe(true)
  } finally {
    try { await a.run(client => client.del(...markers)) } finally { await Promise.all([a.close(), b.close()]) }
  }
})

/** 缓存使用原始字符串，不将空串、协议故障和配置错误混为miss。 */
it('原始字符串/null/空key与空串正确，显式TTL到期、覆盖清TTL且非法TTL不写', async () => {
  const redis = createApiRedis(integrationTargets(process.env).redisUrl)
  const project = randomUUID(), cache = createRedisCache(redis, project)
  const rawKey = (key: string) => redisCachePrefix(project, 'cache') + Buffer.from(key).toString('base64url')
  try {
    expect(await cache.get('missing')).toBeNull()
    await cache.put('', '')
    expect(await cache.get('')).toBe('')
    expect(await redis.run(client => client.pttl(rawKey('')))).toBe(-1)
    await cache.put('expires', '原样{broken-json}', 1)
    expect(await cache.get('expires')).toBe('原样{broken-json}')
    const ttl = await redis.run(client => client.pttl(rawKey('expires')))
    expect(ttl).toBeGreaterThan(0); expect(ttl).toBeLessThanOrEqual(1000)
    await cache.put('overwrite', 'temporary', 1)
    await cache.put('overwrite', 'persistent')
    expect(await redis.run(client => client.pttl(rawKey('overwrite')))).toBe(-1)
    for (const invalid of [0, -1, 1.5, NaN, Infinity, 2_147_483_648]) {
      await expect(cache.put('invalid', 'bad', invalid)).rejects.toThrow('Invalid Redis cache TTL')
      await expect(createRedisAlertDedupe(redis, project).claim('invalid', invalid)).rejects.toThrow('Invalid Redis cache TTL')
    }
    expect(await cache.get('invalid')).toBeNull()
    await new Promise(resolve => setTimeout(resolve, ttl + 30))
    expect(await cache.get('expires')).toBeNull()
    await cache.delete(''); expect(await cache.get('')).toBeNull()
    await cache.delete('missing')
  } finally { try { await cache.clear() } finally { await redis.close() } }
})

it('SCAN只清随机项目的缓存用途，保留队列、其他项目、告警标记', async () => {
  const redis = createApiRedis(integrationTargets(process.env).redisUrl)
  const project = `scan:*?[${randomUUID()}]`, otherProject = project + ':other'
  const cache = createRedisCache(redis, project), other = createRedisCache(redis, otherProject)
  const queue = `bull:probe:${randomUUID()}`
  const marker = redisCachePrefix(project, 'alerts') + Buffer.from('hour').toString('base64url')
  try {
    await Promise.all(Array.from({ length: 160 }, (_, i) => cache.put(`key:${i}`, 'value')))
    await other.put('retained', 'other')
    await redis.run(client => client.set(queue, 'queue-owned'))
    expect(await createRedisAlertDedupe(redis, project).claim('hour', 30)).toBe(true)
    await cache.clear()
    expect(await Promise.all(Array.from({ length: 160 }, (_, i) => cache.get(`key:${i}`))))
      .toEqual(Array(160).fill(null))
    expect(await other.get('retained')).toBe('other')
    expect(await redis.run(client => client.get(queue))).toBe('queue-owned')
    expect(await redis.run(client => client.get(marker))).toBe('1')
  } finally {
    try { await cache.clear(); await other.clear(); await redis.run(client => client.del(queue, marker)) }
    finally { await redis.close() }
  }
})

it('真实WRONGTYPE保留原对象/stack，连接失败不得降级缓存miss', async () => {
  const redis = createApiRedis(integrationTargets(process.env).redisUrl)
  let original: unknown
  const observed: ApiRedis = {
    close: () => redis.close(),
    run: command => redis.run(async client => {
      try { return await command(client) } catch (error) { original = error; throw error }
    }),
  }
  const project = randomUUID(), cache = createRedisCache(observed, project)
  const key = redisCachePrefix(project, 'cache') + Buffer.from('list').toString('base64url')
  try {
    await redis.run(client => client.lpush(key, 'list-value'))
    const error = await cache.get('list').catch(failure => failure)
    expect(error).toBe(original)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(RedisUnavailableError)
    expect(error.stack).toBeTruthy()
    await cache.clear()
    await redis.close()
    await expect(cache.get('missing')).rejects.toBeInstanceOf(RedisUnavailableError)
  } finally { await redis.close() }
})
