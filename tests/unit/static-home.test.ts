import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { Route } from '../../src/routes/{-$locale}/index'
import { SessionProvider } from '../../src/lib/session'
import type { Content } from '../../src/content/en'
import { getContent, loadContent } from '../../src/lib/i18n'
import { homeJsonLd } from '../../src/lib/seo'
import { siteUi } from '../../src/content/site-ui'
import { site } from '../../src/config/site'

const state = vi.hoisted(() => ({ pathname: '/' }))
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: unknown) => ({ options, useSearch: () => ({}) }),
  useRouterState: ({ select }: { select: (state: unknown) => unknown }) => select({ location: { pathname: state.pathname } }),
  useNavigate: () => vi.fn(),
  Link: ({ to, children, params: _params, ...props }: { to: string; children: unknown; params: unknown }) => createElement('a', { href: to, ...props }, children as string),
}))
let homes: Array<{ content: Content; meta: Content['meta']; homePageJsonLd: Content['homePageJsonLd'] }> = []
const originalHome = siteUi.Home
beforeEach(() => {
  vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'workers', siteUrl: 'https://example.com', apiUrl: 'https://example.com', relativeApi: true })
  // 模板行为在未提供独立首页时核对，派生站点的首页另行验证。
  siteUi.Home = undefined
  homes = ['en', 'zh'].map(locale => {
    const content = getContent(locale as 'en' | 'zh')
    return { content, meta: content.meta, homePageJsonLd: content.homePageJsonLd }
  })
})
afterEach(() => {
  siteUi.Home = originalHome
  for (const item of homes) {
    item.content.meta = item.meta
    item.content.homePageJsonLd = item.homePageJsonLd
  }
  vi.unstubAllGlobals()
})
beforeAll(async () => { await Promise.all([loadContent('en'), loadContent('zh')]) })

it.each(['/', '/zh'])('静态首页无需会话且只保留介绍示例和文章：%s', pathname => {
  state.pathname = pathname
  vi.stubGlobal('__APPLICATION_MODE__', 'static')
  const html = renderToStaticMarkup(createElement(Route.options.component!))
  expect(html).toContain('id="examples"')
  expect(html).toContain('id="about"')
  expect(html).not.toContain('href="#create"')
  expect(html).not.toContain('id="pricing"')
  expect(html).not.toContain('id="features"')
  expect(html).not.toContain('type="file"')
})

it('完整首页保留生成器、价格和操作入口', () => {
  vi.stubGlobal('__APPLICATION_MODE__', 'full')
  state.pathname = '/'
  const html = renderToStaticMarkup(createElement(SessionProvider, null, createElement(Route.options.component!)))
  expect(html).toContain('id="pricing"')
  expect(html).toContain('href="#create"')
  expect(html).toContain('type="file"')
})

it('静态结构化数据不声称提供软件服务及报价，完整模式保留', () => {
  const c = getContent('en')
  vi.stubGlobal('__APPLICATION_MODE__', 'static')
  const staticGraph = JSON.stringify(homeJsonLd('en', c.meta.homeDescription, { name: 'example', description: 'example' }))
  expect(staticGraph).not.toContain('SoftwareApplication')
  expect(staticGraph).not.toContain('AggregateOffer')
  expect(staticGraph).toContain('VideoObject')
  vi.stubGlobal('__APPLICATION_MODE__', 'full')
  expect(JSON.stringify(homeJsonLd('en', c.meta.homeDescription, { name: 'example', description: 'example' }))).toContain('AggregateOffer')
})

it.each(['static', 'full'])('默认首页的真实 head 保留模式对应的元信息：%s', async mode => {
  vi.stubGlobal('__APPLICATION_MODE__', mode)
  const c = getContent('en')
  const head = (await Route.options.head!({ params: {} } as never))!
  expect(head.meta).toContainEqual({ title: mode === 'full' ? c.meta.homeTitle : c.whatIs.title })
  expect(head.meta).toContainEqual({ name: 'description', content: mode === 'full' ? c.meta.homeDescription : c.whatIs.paragraphs[0] })
  expect(JSON.stringify(head.scripts)).toContain('VideoObject')
  expect(JSON.stringify(head.scripts).includes('AggregateOffer')).toBe(mode === 'full')
  expect(JSON.stringify(head.scripts).includes('FAQPage')).toBe(mode === 'full')
})

// 本地交互工具不需要模板会话上下文，完整与静态模式均可接管首页。
it.each(['static', 'full'])('独立首页接管正文且不渲染模板生成器：%s', mode => {
  vi.stubGlobal('__APPLICATION_MODE__', mode)
  state.pathname = '/'
  siteUi.Home = () => createElement('section', { id: 'local-tool' }, 'Local photo tool')
  const html = renderToStaticMarkup(createElement(Route.options.component!))
  expect(html).toContain('id="local-tool"')
  expect(html).not.toContain('id="pricing"')
  expect(html).not.toContain('id="examples"')
})

// 真实首页 head 使用站点双语文案，不把默认视频介绍或 JSON-LD 带进工具站。
it.each([
  ['static', 'en'], ['static', 'zh'], ['full', 'en'], ['full', 'zh'],
] as const)('独立首页输出对应语言的标题、描述和地址：%s/%s', async (mode, locale) => {
  vi.stubGlobal('__APPLICATION_MODE__', mode)
  siteUi.Home = () => createElement('section')
  const c = getContent(locale)
  const title = locale === 'zh' ? '浏览器图片工具' : 'Browser image tool'
  const description = locale === 'zh' ? '图片只在你的设备处理。' : 'Images stay on your device.'
  c.meta = { ...c.meta, homeTitle: title, homeDescription: description }
  c.homePageJsonLd = { '@context': 'https://schema.org', '@type': 'WebApplication', name: title }
  const head = (await Route.options.head!({ params: { locale: locale === 'en' ? undefined : locale } } as never))!
  expect(head.meta).toContainEqual({ title })
  expect(head.meta).toContainEqual({ name: 'description', content: description })
  const origin = mode === 'static' ? 'https://example.com' : `https://${site.domain}`
  expect(head.links).toContainEqual({ rel: 'canonical', href: locale === 'en' ? `${origin}${mode === 'static' ? '/' : ''}` : `${origin}/zh` })
  expect(head.links).toContainEqual({ rel: 'alternate', hrefLang: 'zh', href: `${origin}/zh` })
  expect(JSON.stringify(head.scripts)).toContain('WebApplication')
  expect(JSON.stringify(head.scripts)).not.toContain('VideoObject')
})

it('独立首页未提供结构化数据时不生成默认视频数据', async () => {
  vi.stubGlobal('__APPLICATION_MODE__', 'static')
  siteUi.Home = () => createElement('section')
  getContent('en').homePageJsonLd = undefined
  const head = (await Route.options.head!({ params: {} } as never))!
  expect(head.scripts).toEqual([])
})

it('独立首页异常保留原始错误，不静默改回默认首页', () => {
  vi.stubGlobal('__APPLICATION_MODE__', 'static')
  const failure = new Error('tool module failed')
  // 错误示范：不能 catch 后显示视频页，否则部署损坏会被伪装成正常首页。
  siteUi.Home = () => { throw failure }
  expect(() => renderToStaticMarkup(createElement(Route.options.component!))).toThrow(failure)
})
