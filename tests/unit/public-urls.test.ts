import { describe, expect, it } from 'vitest'
import { createPublicUrls, deployTarget } from '../../src/shared/urls'

const configuration = { siteUrl: 'https://site.example', apiUrl: 'https://api.example' }

describe('公开地址按角色固定，不接受请求Host', () => {
  it('网站分享/回跳与API/媒体/OAuth使用各自固定origin', () => {
    const urls = createPublicUrls(configuration)
    expect(urls.website('/zh/v/share-1')).toBe('https://site.example/zh/v/share-1')
    expect(urls.website('/checkout/success?order=ord_1')).toBe('https://site.example/checkout/success?order=ord_1')
    expect(urls.api('/api/me')).toBe('https://api.example/api/me')
    expect(urls.api('/api/generations/gen_1/video')).toBe('https://api.example/api/generations/gen_1/video')
    expect(urls.media('/media/uploads/up_1?exp=1&sig=abc')).toBe('https://api.example/media/uploads/up_1?exp=1&sig=abc')
    expect(urls.oauthCallback()).toBe('https://api.example/api/auth/google/callback')
    // 配置对象后续变化不得改变已启动实例的可信origin。
    const mutable = { ...configuration }, fixed = createPublicUrls(mutable)
    mutable.apiUrl = 'https://forged.example'
    expect(fixed.api('/api/me')).toBe('https://api.example/api/me')
  })
  it('生成回调gen与token分别编码，并保留实际已注册服务商路径', () => {
    const urls = createPublicUrls(configuration)
    for (const provider of ['fal', 'yir', 'nanoapi'] as const) {
      const result = new URL(urls.generationCallback(provider, 'gen +&?#中文', 'token=+&?#中文'))
      expect(result.origin).toBe(configuration.apiUrl)
      expect(result.pathname).toBe(`/api/webhooks/${provider}`)
      expect([...result.searchParams]).toEqual([['gen', 'gen +&?#中文'], ['token', 'token=+&?#中文']])
      expect(result.hash).toBe('')
    }
    expect(() => Reflect.apply(urls.generationCallback, undefined, ['mock', 'gen', 'token'])).toThrow('Invalid callback provider')
  })
  it('本机同源配置仍生成同一origin，浏览器相对路径策略由薄接线层保持', () => {
    const urls = createPublicUrls({ siteUrl: 'http://localhost:3000', apiUrl: 'http://localhost:3000/' })
    expect(urls.website('/dashboard')).toBe('http://localhost:3000/dashboard')
    expect(urls.api('/api/me')).toBe('http://localhost:3000/api/me')
  })
  it.each(['https://evil.example/api/me', '//evil.example/api/me', '/\\evil.example/api/me', '/api/../me', '/api/./me', '/api/%2e%2e/me', '/api/%2Fme', '/api/%5cme', '/api/me\n', '/api/me\u007f'])('危险路径拒绝：%j', value => {
    const urls = createPublicUrls(configuration)
    expect(() => urls.website(value)).toThrow('Invalid public path')
    expect(() => urls.api(value)).toThrow('Invalid public path')
    expect(() => urls.media(value)).toThrow('Invalid public path')
  })
  it('角色路径不能相互冒充', () => {
    const urls = createPublicUrls(configuration)
    expect(() => urls.api('/media/uploads/up')).toThrow('Invalid API path')
    expect(() => urls.api('/apiary')).toThrow('Invalid API path')
    expect(() => urls.media('/api/me')).toThrow('Invalid media path')
    expect(() => urls.media('/mediation')).toThrow('Invalid media path')
  })
  it.each(['', 'not-a-url', 'file:///tmp/secret', 'ftp://host.example', 'https://user:secret@host.example', 'https://host.example/path', 'https://host.example/?key=secret', 'https://host.example/#secret'])('错误origin拒绝且错误不回显配置：%j', value => {
    for (const config of [{ ...configuration, siteUrl: value }, { ...configuration, apiUrl: value }]) {
      expect(() => createPublicUrls(config)).toThrow(/^Invalid public origin$/)
    }
  })
  it('默认workers，明确vps，仅构建/启动选择合法目标', () => {
    expect(deployTarget(undefined)).toBe('workers')
    expect(deployTarget('workers')).toBe('workers')
    expect(deployTarget('vps')).toBe('vps')
    for (const value of ['', 'VPS', 'node', 'workers ']) expect(() => deployTarget(value)).toThrow(/^Invalid DEPLOY_TARGET$/)
  })
})
