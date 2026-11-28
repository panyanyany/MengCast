import { randomUUID } from 'node:crypto'
import type Redis from 'ioredis'
import { expect, it } from 'vitest'
import { integrationTargets } from '../../vitest.integration.config'
import { createApiRedis, RedisUnavailableError } from '../../src/server/platform/redis-api'

/** 超时不重放原命令；只有下次独立请求才能建立新连接。 */
it('真实BLPOP超时后同ApiRedis恢复，失败callback仅执行一次', async () => {
  const api = createApiRedis(integrationTargets(process.env).redisUrl, { commandTimeoutMs: 100 })
  let calls = 0
  try {
    await expect(api.run(client => { calls++; return client.blpop(`recovery:${randomUUID()}`, 0) }))
      .rejects.toBeInstanceOf(RedisUnavailableError)
    expect(await api.run(client => client.ping())).toBe('PONG')
    expect(calls).toBe(1)
  } finally { await api.close() }
})

/** 手动断开仅影响持有的client，恢复请求共享一次连接建立。 */
it('实际断连后并发恢复single-flight，显式close永久阻断恢复', async () => {
  const api = createApiRedis(integrationTargets(process.env).redisUrl)
  let previous: Redis | undefined
  try {
    await api.run(async client => { previous = client; client.disconnect() })
    await expect(api.run(client => client.ping())).rejects.toBeInstanceOf(RedisUnavailableError)
    const clients = new Set<Redis>()
    const results = await Promise.all(Array.from({ length: 20 }, () => api.run(client => {
      clients.add(client); return client.ping()
    })))
    expect(results).toEqual(Array(20).fill('PONG'))
    expect(clients.size).toBe(1)
    expect(clients.has(previous!)).toBe(false)
    await api.close()
    await expect(api.run(client => client.ping())).rejects.toBeInstanceOf(RedisUnavailableError)
  } finally { await api.close() }
})

/** 延迟旧请求的catch，真实验证它不能清掉已恢复的新session。 */
it('旧session迟到异常不破坏新session，close取消进行中的命令', async () => {
  const api = createApiRedis(integrationTargets(process.env).redisUrl, { commandTimeoutMs: 100 })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let failed!: () => void
  const observed = new Promise<void>(resolve => { failed = resolve })
  const late = api.run(async client => {
    try { return await client.blpop(`late:${randomUUID()}`, 0) }
    catch (error) { failed(); await gate; throw error }
  }).catch(error => error)
  try {
    await observed
    await expect(api.run(client => client.ping())).rejects.toBeInstanceOf(RedisUnavailableError)
    const fresh = await api.run(async client => { await client.ping(); return client })
    release()
    expect(await late).toBeInstanceOf(RedisUnavailableError)
    expect(await api.run(async client => { expect(client).toBe(fresh); return client.ping() })).toBe('PONG')
    let started!: () => void
    const sent = new Promise<void>(resolve => { started = resolve })
    const pending = api.run(client => {
      const command = client.blpop(`closing:${randomUUID()}`, 0)
      started()
      return command
    }).catch(error => error)
    await sent
    await api.close()
    expect(await pending).toBeInstanceOf(RedisUnavailableError)
    expect(fresh.status).toBe('end')
    await expect(api.run(client => client.ping())).rejects.toBeInstanceOf(RedisUnavailableError)
  } finally { release(); await late; await api.close() }
})
