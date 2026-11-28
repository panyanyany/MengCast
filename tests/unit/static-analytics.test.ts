import { runInNewContext } from 'node:vm'
import { UMAMI_STRIP_FRAGMENT } from '../../src/lib/umami-tracker'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { site } from '../../src/config/site'
import { Route } from '../../src/routes/__root'

vi.mock('@tanstack/react-router', async importOriginal => ({ ...await importOriginal<typeof import('@tanstack/react-router')>(), createRootRoute: (options: unknown) => ({ options }) }))
beforeEach(() => vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'workers', siteUrl: 'https://site.example', apiUrl: 'https://site.example', relativeApi: true }))
const initial = { ...site.analytics }
afterEach(() => {
  Object.assign(site.analytics, initial)
  vi.unstubAllGlobals()
})

// 读取真实根路由的head输出，不另外复制一份统计脚本生成逻辑。
function analyticsScripts() {
  const head = Route.options.head! as () => { scripts: Array<Record<string, unknown>> }
  return head().scripts.filter(script => script['data-website-id'])
}

it('静态模式只有ID时不请求不存在的代理', () => {
  vi.stubGlobal('__APPLICATION_MODE__', 'static')
  Object.assign(site.analytics, { umamiWebsiteId: 'test-site', umamiScriptUrl: '' })
  expect(analyticsScripts()).toEqual([])
})

it.each(['static', 'full'])('%s模式使用公开Umami脚本且保留网站ID', mode => {
  vi.stubGlobal('__APPLICATION_MODE__', mode)
  Object.assign(site.analytics, { umamiWebsiteId: 'test-site', umamiScriptUrl: 'https://analytics.example/script.js' })
  expect(analyticsScripts()).toEqual([{ src: 'https://analytics.example/script.js', defer: true, 'data-website-id': 'test-site', 'data-exclude-hash': 'true', 'data-before-send': UMAMI_STRIP_FRAGMENT }])
})

it('完整模式保留原后端代理，空ID不加载统计', () => {
  vi.stubGlobal('__APPLICATION_MODE__', 'full')
  Object.assign(site.analytics, { umamiWebsiteId: 'test-site', umamiScriptUrl: '' })
  expect(analyticsScripts()).toEqual([{ src: '/s/script.js', defer: true, 'data-website-id': 'test-site', 'data-exclude-hash': 'true', 'data-before-send': UMAMI_STRIP_FRAGMENT }])
  Object.assign(site.analytics, { umamiWebsiteId: '' })
  expect(analyticsScripts()).toEqual([])
})

it.each(['static', 'full'])('%s入口支持新版 Google tag 并拒绝双填或非法 ID', mode => {
  vi.stubGlobal('__APPLICATION_MODE__', mode)
  const head = Route.options.head! as () => { scripts: Array<Record<string, unknown>> }
  Object.assign(site.analytics, { googleTagId: 'GTM-TEST123', ga4Id: '' })
  expect(head().scripts.some(script => String(script.children).includes('/gtm.js?id='))).toBe(false)
  Object.assign(site.analytics, { ga4Id: 'G-TEST' })
  expect(head).toThrow('Google')
  Object.assign(site.analytics, { ga4Id: '', googleTagId: 'invalid' })
  expect(head).toThrow('Google')
})


it('发送钩子仅清除首屏和来源片段，保留页面事件及查询参数', () => {
  vi.stubGlobal('__APPLICATION_MODE__', 'full')
  Object.assign(site.analytics, { umamiWebsiteId: 'test-site', umamiScriptUrl: '' })
  const head = Route.options.head! as () => { scripts: Array<Record<string, unknown>> }
  const script = head().scripts.find(item => String(item.children).includes(UMAMI_STRIP_FRAGMENT))
  const window: Record<string, (type: string, payload: Record<string, string>) => unknown> = {}
  runInNewContext(String(script?.children), { window })
  expect(window[UMAMI_STRIP_FRAGMENT]!('event', {
    url: '/phone-upload?lang=zh#dummy-token', referrer: '/admin#tab', name: 'upload',
  })).toEqual({ url: '/phone-upload?lang=zh', referrer: '/admin', name: 'upload' })
})
