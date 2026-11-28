import { randomUUID } from 'node:crypto'
import { createServer, type Socket } from 'node:net'
import { once } from 'node:events'
import Redis from 'ioredis'
import { describe, expect, it } from 'vitest'
import { integrationTargets } from '../../vitest.integration.config'

/** 静默服务器只控制本用例的连接，不暂停共享Redis或修改其配置。 */
async function silentServer() {
  const sockets = new Set<Socket>()
  const server = createServer(socket => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    socket.resume()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing isolated TCP port')
  return {
    port: address.port,
    /** 先销毁所有持有的socket，再等待服务端关闭，防止超时探针泄漏资源。 */
    async close() {
      const closed = [...sockets].map(socket => new Promise<void>(resolve => {
        socket.once('close', () => resolve())
        socket.destroy()
      }))
      await Promise.all(closed)
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      expect(sockets.size).toBe(0)
    },
  }
}

const bounded = {
  lazyConnect: true, enableReadyCheck: false, enableOfflineQueue: false,
  retryStrategy: null, maxRetriesPerRequest: 0, connectTimeout: 1000, commandTimeout: 1000,
} as const

describe('ioredis真实依赖能力', () => {
  it('隔离Redis实际执行SET EX/GET/PTTL/DEL并QUIT关闭连接', async () => {
    const redis = new Redis(integrationTargets(process.env).redisUrl, bounded)
    const errors: Error[] = []
    redis.on('error', error => errors.push(error))
    const key = `dependency-probe:${randomUUID()}`
    try {
      await redis.connect()
      expect(await redis.set(key, 'probe-value', 'EX', 30)).toBe('OK')
      expect(await redis.get(key)).toBe('probe-value')
      const ttl = await redis.pttl(key)
      expect(ttl).toBeGreaterThan(0)
      expect(ttl).toBeLessThanOrEqual(30_000)
      expect(await redis.del(key)).toBe(1)
      expect(await redis.get(key)).toBeNull()
      expect(await redis.pttl(key)).toBe(-2)
      const ended = once(redis, 'end')
      expect(await redis.quit()).toBe('OK')
      await ended
      expect(redis.status).toBe('end')
      expect(errors).toEqual([])
    } finally {
      // 清理仅涉及本次随机键；任何失败也必须关闭本用例持有的连接。
      try { if (redis.status === 'ready') await redis.del(key) } finally { redis.disconnect() }
    }
  })

  it('已建立TCP连接的真实命令超时拒绝，保留Error与堆栈', async () => {
    const server = await silentServer()
    const redis = new Redis({ ...bounded, host: '127.0.0.1', port: server.port, commandTimeout: 150 })
    const errors: Error[] = []
    redis.on('error', error => errors.push(error))
    try {
      await redis.connect()
      const started = performance.now()
      const failure: unknown = await redis.ping().catch(error => error)
      expect(failure).toBeInstanceOf(Error)
      expect((failure as Error).message).toBe('Command timed out')
      expect((failure as Error).stack).toBeTruthy()
      expect(performance.now() - started).toBeLessThan(3000)
      expect(errors).toEqual([])
    } finally {
      redis.disconnect()
      await server.close()
      expect(redis.status).toBe('end')
    }
  })

  it('静默TCP端点使真实TLS握手连接超时，原始ETIMEDOUT不被吞掉', async () => {
    const server = await silentServer()
    const redis = new Redis({ ...bounded, host: '127.0.0.1', port: server.port, tls: {}, connectTimeout: 150 })
    const errors: Error[] = []
    redis.on('error', error => errors.push(error))
    try {
      const started = performance.now()
      const failure: unknown = await redis.connect().catch(error => error)
      expect(failure).toBeInstanceOf(Error)
      const timeout = errors.find(error => 'code' in error && error.code === 'ETIMEDOUT')
      expect(timeout).toBeInstanceOf(Error)
      expect(timeout?.message).toBe('connect ETIMEDOUT')
      expect(timeout?.stack).toBeTruthy()
      expect(performance.now() - started).toBeLessThan(3000)
    } finally {
      redis.disconnect()
      await server.close()
      expect(redis.status).toBe('end')
    }
  })
})
