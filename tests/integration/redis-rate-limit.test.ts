import { randomUUID } from 'node:crypto'
import { createServer, type Socket } from 'node:net'
import { once } from 'node:events'
import { expect, it } from 'vitest'
import { integrationTargets } from '../../vitest.integration.config'
import { createApiRedis, RedisUnavailableError } from '../../src/server/platform/redis-api'
import { createRedisRateLimit, redisRateLimitKey } from '../../src/server/platform/redis-rate-limit'

const url = () => integrationTargets(process.env).redisUrl
/** 每次只清理随机项目键，不影响其他测试或共享Redis实例。 */
it('双连接并发准确额度、首次TTL、策略和分段编码隔离、窗口到期重置', async () => {
  const a = createApiRedis(url()), b = createApiRedis(url())
  const project = `rate-probe:${randomUUID()}`
  const keys = ['auth', 'upload'].map(policy => redisRateLimitKey(project, policy, 'user:a'))
  try {
    const policies = [a, b].map(redis => createRedisRateLimit(redis, project, 'auth', 7, 1))
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) => policies[i % 2]!.limit('user:a')))
    expect(results.filter(result => result.success)).toHaveLength(7)
    expect(await a.run(redis => redis.get(keys[0]!))).toBe('30')
    const ttl = await a.run(redis => redis.pttl(keys[0]!))
    expect(ttl).toBeGreaterThan(0); expect(ttl).toBeLessThanOrEqual(1000)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect((await policies[1]!.limit('user:a')).success).toBe(false)
    expect(await a.run(redis => redis.pttl(keys[0]!))).toBeLessThan(ttl)
    expect((await createRedisRateLimit(a, project, 'upload', 1, 1).limit('user:a')).success).toBe(true)
    expect(redisRateLimitKey('a:b', 'c', '')).not.toBe(redisRateLimitKey('a', 'b:c', ''))
    expect(redisRateLimitKey(project, 'auth', 'user:a')).not.toBe(redisRateLimitKey(project, 'auth:user', 'a'))
    await new Promise(resolve => setTimeout(resolve, ttl + 30))
    expect((await policies[0]!.limit('user:a')).success).toBe(true)
    expect(await a.run(redis => redis.get(keys[0]!))).toBe('1')
  } finally {
    try { await a.run(redis => redis.del(...keys)) } finally { await Promise.all([a.close(), b.close()]) }
  }
})

/** 未知Redis错误是程序故障，不能包装成正常超限或依赖不可用。 */
it('WRONGTYPE保留原ReplyError对象和堆栈，连接仍可使用', async () => {
  const redis = createApiRedis(url()), project = randomUUID()
  const key = redisRateLimitKey(project, 'auth', 'user')
  let original: unknown
  try {
    await redis.run(client => client.set(key, 'not-an-integer'))
    try {
      await redis.run(async client => {
        try { return await client.incr(key) } catch (error) { original = error; throw error }
      })
      throw new Error('Expected Redis ReplyError')
    } catch (error) {
      expect(error).toBe(original)
      expect(error).not.toBeInstanceOf(RedisUnavailableError)
      expect((error as Error).stack).toBeTruthy()
    }
    await expect(createRedisRateLimit(redis, project, 'auth', 1, 1).limit('user')).rejects.not.toBeInstanceOf(RedisUnavailableError)
    expect(await redis.run(client => client.ping())).toBe('PONG')
  } finally {
    try { await redis.run(client => client.del(key)) } finally { await redis.close() }
  }
})

it('实际命令超时废弃连接，下个请求恢复且保留原始cause', async () => {
  const redis = createApiRedis(url(), { commandTimeoutMs: 150 })
  const key = `blocking-probe:${randomUUID()}`
  let original: unknown
  try {
    const started = performance.now()
    const error = await redis.run(async client => {
      try { return await client.blpop(key, 0) } catch (failure) { original = failure; throw failure }
    }).catch(failure => failure)
    expect(error).toBeInstanceOf(RedisUnavailableError)
    expect(error.cause).toBe(original)
    expect(error.cause.message).toBe('Command timed out')
    expect(error.cause.stack).toBeTruthy()
    expect(performance.now() - started).toBeLessThan(3000)
    expect(await redis.run(client => client.ping())).toBe('PONG')
  } finally { await redis.close(); await redis.close() }
})

it('仅断开持有的真实client，有界拒绝而非假装额度不足', async () => {
  const redis = createApiRedis(url())
  try {
    await redis.run(async client => { client.disconnect() })
    const started = performance.now()
    await expect(createRedisRateLimit(redis, 'disconnect-probe', 'auth', 1, 1).limit('user'))
      .rejects.toBeInstanceOf(RedisUnavailableError)
    expect(performance.now() - started).toBeLessThan(3000)
  } finally { await redis.close() }
})

/** TLS握手连接超时只影响自有随机TCP端口，所有socket逐一关闭。 */
it('API连接超时保留实际ETIMEDOUT并结束重试', async () => {
  const sockets = new Set<Socket>()
  const server = createServer(socket => {
    sockets.add(socket); socket.on('error', () => {}); socket.on('close', () => sockets.delete(socket)); socket.resume()
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing isolated port')
  const redis = createApiRedis(`rediss://127.0.0.1:${address.port}`, { connectTimeoutMs: 150 })
  try {
    const started = performance.now()
    const error = await redis.run(client => client.ping()).catch(failure => failure)
    expect(error).toBeInstanceOf(RedisUnavailableError)
    expect(error.cause.code).toBe('ETIMEDOUT')
    expect(error.cause.stack).toBeTruthy()
    expect(performance.now() - started).toBeLessThan(3000)
    await expect(redis.run(client => client.ping())).rejects.toBeInstanceOf(RedisUnavailableError)
  } finally {
    await redis.close()
    await Promise.all([...sockets].map(socket => new Promise<void>(resolve => {
      socket.once('close', () => resolve()); socket.destroy()
    })))
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    expect(sockets.size).toBe(0)
  }
})
