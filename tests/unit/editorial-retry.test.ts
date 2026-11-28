import { describe, expect, it, vi } from 'vitest'
import { callEditorialProviders, editorialHttpError, EditorialProviderError } from '../../scripts/editorial-retry.ts'

describe('采编供应商调用', () => {
  it('先用完首选的重试，再接受备用供应商成功返回的空结果', async () => {
    const diagnostics = vi.fn()
    const primary = vi.fn(async () => {
      throw new EditorialProviderError('temporary', { status: 503 })
    })
    const secondary = vi.fn(async () => [] as string[])
    const unused = vi.fn(async () => ['多余供应商'])

    const result = await callEditorialProviders([
      { name: 'primary', request: primary },
      { name: 'secondary', request: secondary },
      { name: 'unused', request: unused },
    ], { onAttempt: diagnostics })

    expect(result).toEqual({ provider: 'secondary', value: [] })
    expect(diagnostics.mock.calls.map(([event]) => event)).toEqual([
      { provider: 'primary', attempt: 1, result: 'temporary', status: 503, elapsedMs: expect.any(Number) },
      { provider: 'primary', attempt: 2, result: 'temporary', status: 503, elapsedMs: expect.any(Number) },
      { provider: 'primary', attempt: 3, result: 'temporary', status: 503, elapsedMs: expect.any(Number) },
      { provider: 'secondary', attempt: 1, result: 'success', elapsedMs: expect.any(Number) },
    ])
    expect(unused).not.toHaveBeenCalled()
  })

  it('首选超时后取消该连接，仍用独立信号尝试备用', async () => {
    let primarySignal: AbortSignal | undefined
    const result = await callEditorialProviders([
      { name: 'primary', request: signal => {
        primarySignal = signal
        return new Promise<string>(() => {})
      } },
      { name: 'secondary', request: async signal => {
        expect(signal.aborted).toBe(false)
        return '线索'
      } },
    ], { timeoutMs: 200, attemptTimeoutMs: 20 })
    expect(primarySignal?.aborted).toBe(true)
    expect(result).toEqual({ provider: 'secondary', value: '线索' })
  })

  it('供应商要求的等待超过剩余时间时立即转到备用', async () => {
    const rateLimit = editorialHttpError(new Response('私有上游错误', { status: 429, headers: { 'Retry-After': '120' } }))
    expect(rateLimit).toMatchObject({ code: 'rate-limited', retryAfterMs: 120_000 })
    expect(rateLimit.message).not.toContain('私有')
    const primary = vi.fn(async () => { throw rateLimit })
    await expect(callEditorialProviders([
      { name: 'primary', request: primary },
      { name: 'secondary', request: async () => '线索' },
    ], { timeoutMs: 500 })).resolves.toEqual({ provider: 'secondary', value: '线索' })
    expect(primary).toHaveBeenCalledTimes(1)
  })

  it('供应商凭据错误跳过当前配置并尝试备用，缺少备用时返回安全错误', async () => {
    const primary = vi.fn(async () => {
      throw editorialHttpError(new Response('私有上游错误', { status: 403 }))
    })
    await expect(callEditorialProviders([
      { name: 'primary', request: primary },
      { name: 'secondary', request: async () => '线索' },
    ])).resolves.toEqual({ provider: 'secondary', value: '线索' })
    expect(primary).toHaveBeenCalledTimes(1)
    await expect(callEditorialProviders([{ name: 'primary', request: primary }])).rejects.toMatchObject({
      message: '采编供应商调用失败：credentials', code: 'credentials', status: 403,
    })
  })

  it('固定参数错误终止调用，不尝试备用供应商', async () => {
    const secondary = vi.fn(async () => '线索')
    await expect(callEditorialProviders([
      { name: 'primary', request: async () => { throw editorialHttpError(new Response(null, { status: 400 })) } },
      { name: 'secondary', request: secondary },
    ])).rejects.toMatchObject({ code: 'invalid-input', status: 400 })
    expect(secondary).not.toHaveBeenCalled()
  })

  it('隐藏未经分类的网络错误原文并完成两次重试', async () => {
    const primary = vi.fn(async () => { throw new Error('私有请求 URL 和密钥') })
    await expect(callEditorialProviders([{ name: 'primary', request: primary }])).rejects.toMatchObject({
      message: '采编供应商调用失败：network', code: 'network',
    })
    expect(primary).toHaveBeenCalledTimes(3)
  })
})
