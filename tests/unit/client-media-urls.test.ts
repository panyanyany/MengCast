import { afterEach, expect, it, vi } from 'vitest'
import { publicApiHref, publicMediaHref, publicWebsiteHref } from '../../src/lib/public-configuration'

afterEach(() => vi.unstubAllGlobals())
/** API相对合同只在浏览器出口按角色转换，不改后端Generation数据。 */
it('成片播放下载与分享链接各用固定公开origin', () => {
  vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'vps', siteUrl: 'https://site.example', apiUrl: 'https://api.example', relativeApi: false })
  expect(publicApiHref('/api/generations/id/video')).toBe('https://api.example/api/generations/id/video')
  expect(publicApiHref('/api/generations/id/video?download=1')).toBe('https://api.example/api/generations/id/video?download=1')
  expect(publicMediaHref('/media/shares/id/video')).toBe('https://api.example/media/shares/id/video')
  expect(publicWebsiteHref('/zh/v/share')).toBe('https://site.example/zh/v/share')
  expect(() => publicWebsiteHref('//evil.example/v/id')).toThrow('Invalid public path')
})

it('既有Workers同源视频与分享导航保相对路径', () => {
  vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'workers', siteUrl: 'https://site.example', apiUrl: 'https://site.example', relativeApi: true })
  expect(publicApiHref('/api/generations/id/video')).toBe('/api/generations/id/video')
  expect(publicWebsiteHref('/v/share')).toBe('/v/share')
})

/** 错误示范：静态站不能把网站来源当作API来源，误调用必须明确报错。 */
it('纯静态网站链接无需API配置，后端调用立即失败', () => {
  vi.stubGlobal('__PUBLIC_CONFIGURATION__', { siteUrl: 'https://site.example' })
  expect(publicWebsiteHref('/guides')).toBe('https://site.example/guides')
  expect(() => publicApiHref('/api/session')).toThrow('Backend unavailable in static site')
  expect(() => publicMediaHref('/media/shares/id/video')).toThrow('Backend unavailable in static site')
})
