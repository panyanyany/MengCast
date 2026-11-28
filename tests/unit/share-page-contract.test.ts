import { afterEach, expect, it, vi } from 'vitest'
import { publicMediaHref } from '../../src/lib/public-configuration'
import { ApiProtocolError } from '../../src/lib/api'

afterEach(() => vi.unstubAllGlobals())
it('媒体固定API origin供真实页面视频和OG，默认Workers仍相对', () => {
  vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'vps', siteUrl: 'https://site.example', apiUrl: 'https://api.example', relativeApi: false })
  expect(publicMediaHref('/media/shares/abcdefghijklmnop/video')).toBe('https://api.example/media/shares/abcdefghijklmnop/video')
  expect(() => publicMediaHref('//outside.example/video')).toThrow()
  expect(() => publicMediaHref('/api/me')).toThrow('Invalid media path')
  vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'workers', siteUrl: 'https://site.example', apiUrl: 'https://site.example', relativeApi: true })
  expect(publicMediaHref('/media/shares/abcdefghijklmnop/video')).toBe('/media/shares/abcdefghijklmnop/video')
  expect(publicMediaHref('/media/shares/abcdefghijklmnop/video', true)).toBe('https://site.example/media/shares/abcdefghijklmnop/video')
})
it('实际分享loader仅明确missing业务值展示gone，原网络异常交route边界', async () => {
  // 使用真实路由导出loader步骤；不渲染假UI或按源码字符串断言catch存在。
  vi.stubGlobal('window', {})
  vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'vps', siteUrl: 'https://site.example', apiUrl: 'https://api.example', relativeApi: false })
  const { fetchShare } = await import('../../src/routes/{-$locale}/v.$shareId')
  const error = new Error('upstream disconnected')
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(error))
  await expect(fetchShare('abcdefghijklmnop')).rejects.toBe(error)
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ share: { state: 'missing' } }), { headers: { 'content-type': 'application/json' } })))
  expect(await fetchShare('abcdefghijklmnop')).toEqual({ state: 'missing' })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('broken-json', { headers: { 'content-type': 'application/json' } })))
  await expect(fetchShare('abcdefghijklmnop')).rejects.toBeInstanceOf(ApiProtocolError)
})
