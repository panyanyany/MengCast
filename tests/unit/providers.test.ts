import { describe, expect, it } from 'vitest'
import { activePaymentProviderId } from '#/server/payments'
import { activeVideoProviderId, getVideoProvider, type VideoConfiguration } from '#/server/video'
import { defaultStyle } from '#/config/site'

// mock 支付/生成在生产环境必须不可用，否则任何人都能免费充值
describe('provider 选择', () => {
  const env = (vars: Record<string, string>) => vars as unknown as Env

  it('非生产环境允许 mock', () => {
    expect(activePaymentProviderId(env({ APP_ENV: 'development', PAYMENT_PROVIDER: 'mock' }))).toBe('mock')
    expect(activeVideoProviderId(env({ APP_ENV: 'preview', VIDEO_PROVIDER: 'mock' }))).toBe('mock')
  })

  it('生产环境和 staging 拒绝 mock，未知 provider 也拒绝', () => {
    expect(() => activePaymentProviderId(env({ APP_ENV: 'production', PAYMENT_PROVIDER: 'mock' }))).toThrow(/PAYMENT_PROVIDER/)
    expect(() => activeVideoProviderId(env({ APP_ENV: 'production', VIDEO_PROVIDER: 'mock' }))).toThrow(/VIDEO_PROVIDER/)
    // staging 部署在公开的 workers.dev 上，mock 支付等于免费充值
    expect(() => activePaymentProviderId(env({ APP_ENV: 'staging', PAYMENT_PROVIDER: 'mock' }))).toThrow(/PAYMENT_PROVIDER/)
    expect(() => activePaymentProviderId(env({ APP_ENV: 'development', PAYMENT_PROVIDER: 'creem' }))).toThrow()
  })

  it('生产环境正常选择 waffo / dodo / fal / yir / nanoapi', () => {
    expect(activePaymentProviderId(env({ APP_ENV: 'production', PAYMENT_PROVIDER: 'waffo' }))).toBe('waffo')
    expect(activePaymentProviderId(env({ APP_ENV: 'production', PAYMENT_PROVIDER: 'dodo' }))).toBe('dodo')
    expect(activeVideoProviderId(env({ APP_ENV: 'production', VIDEO_PROVIDER: 'fal' }))).toBe('fal')
    expect(activeVideoProviderId(env({ APP_ENV: 'production', VIDEO_PROVIDER: 'yir' }))).toBe('yir')
    expect(activeVideoProviderId(env({ APP_ENV: 'production', VIDEO_PROVIDER: 'nanoapi' }))).toBe('nanoapi')
  })
})

/** 原生普通配置没有Env平台绑定，显式旧任务provider优先于当前选择。 */
it('普通配置选择真实provider，不读取Env绑定；显式provider保旧任务身份', () => {
  const configuration: VideoConfiguration = { APP_ENV: 'development', VIDEO_PROVIDER: 'mock', SITE_URL: 'https://site.example',
    FAL_KEY: 'synthetic-fal', YIR_API_KEY: 'synthetic-yir', NANOAPI_API_KEY: 'synthetic-nano' }
  for (const key of ['DB', 'KV', 'R2', 'VIDEO_QUEUE']) Object.defineProperty(configuration, key, {
    get() { throw new Error('Unexpected Env binding read') },
  })
  for (const id of ['fal', 'yir', 'nanoapi'] as const) {
    expect(activeVideoProviderId({ ...configuration, VIDEO_PROVIDER: id })).toBe(id)
    expect(getVideoProvider(configuration, id).id).toBe(id)
  }
  expect(getVideoProvider(configuration).id).toBe('mock')
  expect(() => getVideoProvider(configuration, 'unknown')).toThrowError(expect.objectContaining({ status: 503, code: 'video_not_configured' }))
  for (const APP_ENV of ['production', 'staging']) {
    const blocked = { ...configuration, APP_ENV }
    expect(() => activeVideoProviderId(blocked)).toThrowError(expect.objectContaining({ code: 'video_not_configured' }))
    expect(() => getVideoProvider(blocked, 'mock')).toThrowError(expect.objectContaining({ code: 'video_not_configured' }))
    expect(getVideoProvider(blocked, 'yir').id).toBe('yir')
  }
})

it('mock生成保原meta/固定源key与完成、失败、hang协议', async () => {
  const provider = getVideoProvider({ APP_ENV: 'development', SITE_URL: 'https://site.example', VIDEO_PROVIDER: 'mock' })
  const before = Date.now()
  const result = await provider.submit({ generationId: 'gen', style: defaultStyle, durationSeconds: 12,
    imageUrl: 'image', sourceVideoUrl: 'video', sourceVideoKey: 'templates/frozen.mp4', webhookUrl: 'https://callback.example', meta: { custom: 'kept' } })
  expect(result).toMatchObject({ requestId: 'mock_gen', meta: { custom: 'kept', sourceKey: 'templates/frozen.mp4' } })
  expect(Number(result.meta.readyAt)).toBeGreaterThanOrEqual(before + 3000)
  expect(Number(result.meta.readyAt)).toBeLessThanOrEqual(Date.now() + 3000)
  expect(await provider.status(result.requestId, { ...result.meta, readyAt: 0 })).toEqual({ state: 'completed', output: { r2Key: 'templates/frozen.mp4' } })
  expect(await provider.status(result.requestId, { ...result.meta, readyAt: 0, mockOutcome: 'fail' })).toEqual({ state: 'failed', code: 'mock_failure', message: 'Simulated provider failure' })
  expect(await provider.status(result.requestId, { ...result.meta, readyAt: 0, mockOutcome: 'hang' })).toEqual({ state: 'pending' })
  expect(provider.costCents(12, defaultStyle.id)).toBe(0)
})
