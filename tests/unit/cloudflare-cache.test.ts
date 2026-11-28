import { describe, expect, it, vi } from 'vitest'
import { createCloudflareCache, createBestEffortKvAlertDedupe } from '#/server/platform/cloudflare-cache'
import { createCloudflareRateLimit } from '#/server/platform/rate-limit'

// 内存仅是外部KV测试替身，不作为任何运行时降级实现。
function binding() {
  const data = new Map<string, string>()
  return { data, get: vi.fn(async (key: string, _options?: { type: 'text'; cacheTtl: number }) => data.get(key) ?? null),
    put: vi.fn(async (key: string, value: string, _options?: { expirationTtl?: number }) => { data.set(key, value) }),
    delete: vi.fn(async (key: string) => { data.delete(key) }) }
}

describe('Cloudflare缓存及限流能力', () => {
  it('真实调用缓存边界，保留TTL、空键和删除后未命中', async () => {
    const kv = binding(), cache = createCloudflareCache(kv)
    expect(await cache.get('')).toBeNull()
    await cache.put('', 'settings', 60)
    expect(await cache.get('')).toBe('settings')
    expect(kv.put).toHaveBeenCalledWith('', 'settings', { expirationTtl: 60 })
    await cache.put('', '')
    expect(await cache.get('')).toBe('')
    await cache.delete('')
    expect(await cache.get('')).toBeNull()
  })

  it('版本设置缓存保留显式60秒边缘读取选项，普通缓存不强加选项', async () => {
    const kv = binding()
    await createCloudflareCache(kv, { readCacheTtl: 60 }).get('settings:v2:1')
    expect(kv.get).toHaveBeenLastCalledWith('settings:v2:1', { type: 'text', cacheTtl: 60 })
    await createCloudflareCache(kv).get('alert')
    expect(kv.get).toHaveBeenLastCalledWith('alert')
  })

  it('普通缓存无TTL不生成失效时间，KV故障保持原错误', async () => {
    const kv = binding(), cache = createCloudflareCache(kv)
    await cache.put('key', 'value')
    expect(kv.put).toHaveBeenCalledWith('key', 'value', undefined)
    const failure = new Error('KV unavailable')
    kv.get.mockRejectedValueOnce(failure)
    await expect(cache.get('key')).rejects.toBe(failure)
    kv.put.mockRejectedValueOnce(failure)
    await expect(cache.put('key', 'next')).rejects.toBe(failure)
    kv.delete.mockRejectedValueOnce(failure)
    await expect(cache.delete('key')).rejects.toBe(failure)
  })

  it('告警领取保留TTL并拒绝重复，但明确不是原子锁', async () => {
    const kv = binding(), dedupe = createBestEffortKvAlertDedupe(kv)
    expect(dedupe.consistency).toBe('best-effort')
    expect(await dedupe.claim('alert', 60)).toBe(true)
    expect(await dedupe.claim('alert', 60)).toBe(false)
    expect(kv.put).toHaveBeenCalledWith('alert', '1', { expirationTtl: 60 })
    kv.data.delete('alert')
    expect(await dedupe.claim('alert', 60)).toBe(true)
  })

  it('告警KV故障不是已领取，保留原异常且不发送新写入', async () => {
    const kv = binding(), dedupe = createBestEffortKvAlertDedupe(kv)
    const failure = new Error('KV unavailable')
    kv.get.mockRejectedValueOnce(failure)
    await expect(dedupe.claim('alert', 60)).rejects.toBe(failure)
    expect(kv.data.size).toBe(0)
  })

  it('缺失限流器明确503，配置缺失不能静默放行', () => {
    expect(() => createCloudflareRateLimit(undefined)).toThrowError(expect.objectContaining({ status: 503, code: 'server_misconfigured' }))
  })

  it('已配置限流按实际结果拒绝或允许，未知故障原样抛出', async () => {
    const failure = new Error('limiter unavailable')
    const limit = vi.fn().mockResolvedValueOnce({ success: false }).mockResolvedValueOnce({ success: true }).mockRejectedValueOnce(failure)
    const limiter = createCloudflareRateLimit({ limit })
    expect(await limiter.limit('account')).toEqual({ success: false })
    expect(await limiter.limit('account')).toEqual({ success: true })
    await expect(limiter.limit('account')).rejects.toBe(failure)
    expect(limit).toHaveBeenCalledWith({ key: 'account' })
  })
})
