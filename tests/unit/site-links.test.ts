import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { Nav } from '../../src/components/Nav'
import { CookieSettingsButton, Footer } from '../../src/components/Footer'
import { siteUi } from '../../src/content/site-ui'
import { CONSENT_OPEN_EVENT } from '../../src/lib/consent'
import { getContent, loadContent } from '../../src/lib/i18n'
import { homeActionHref, siteLinkHref } from '../../src/lib/site-links'

const state = vi.hoisted(() => ({ pathname: '/' }))
// 仅替换路由和会话边界，文案、页面范围与导航/页脚均使用真实实现。
vi.mock('@tanstack/react-router', () => ({
  useRouterState: ({ select }: { select: (state: unknown) => unknown }) => select({ location: { pathname: state.pathname } }),
  useNavigate: () => vi.fn(),
  Link: ({ to, children, params: _params, ...props }: { to: string; children: ReactNode; params: unknown }) => createElement('a', { href: to, ...props }, children),
}))
vi.mock('../../src/lib/session', () => ({ useSession: () => ({ user: null, loading: false }) }))

const originalHome = siteUi.Home
const originals = new Map<string, Pick<ReturnType<typeof getContent>, 'navigationLinks' | 'footerLinks' | 'homeAction'>>()
beforeAll(async () => {
  await Promise.all([loadContent('en'), loadContent('zh')])
  for (const locale of ['en', 'zh'] as const) {
    const { navigationLinks, footerLinks, homeAction } = getContent(locale)
    originals.set(locale, { navigationLinks, footerLinks, homeAction })
  }
})
beforeEach(() => {
  state.pathname = '/'
  siteUi.Home = undefined
  // 默认外壳用例显式清空站点覆盖，避免派生工具站的实际配置改变测试前提。
  for (const locale of ['en', 'zh'] as const) Object.assign(getContent(locale), {
    navigationLinks: undefined, footerLinks: undefined, homeAction: undefined,
  })
  vi.stubGlobal('__APPLICATION_MODE__', 'static')
  vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'workers', siteUrl: 'https://example.com', apiUrl: 'https://example.com', relativeApi: true })
})
afterEach(() => {
  siteUi.Home = originalHome
  for (const locale of ['en', 'zh'] as const) Object.assign(getContent(locale), originals.get(locale))
  vi.unstubAllGlobals()
})

it('默认视频导航保留静态样例和完整模式功能/价格入口', () => {
  expect(renderToStaticMarkup(createElement(Nav))).toContain('href="/#examples"')
  vi.stubGlobal('__APPLICATION_MODE__', 'full')
  const html = renderToStaticMarkup(createElement(Nav))
  for (const href of ['/#features', '/#examples', '/pricing']) expect(html).toContain(`href="${href}"`)
})

it('自定义首页缺省导航移除不存在的视频锚点，保留指南', () => {
  siteUi.Home = () => null
  const html = renderToStaticMarkup(createElement(Nav))
  // 错误示范：更换正文却继续输出视频锚点，链接看似正常但无法到达工具。
  expect(html).not.toContain('#examples')
  expect(html).not.toContain('#features')
  expect(html).toContain('href="/guides"')
})

it('实际导航按中文路径解析配置，过滤静态不可用页面并保留外链', () => {
  state.pathname = '/zh/guides'
  getContent('zh').navigationLinks = [
    { href: '/#compress', label: '压缩图片' },
    { href: '/guides?topic=images#tips', label: '帮助' },
    { href: '/pricing?plan=one', label: '不可用价格' },
    { href: 'https://docs.example/help', label: '外部帮助' },
  ]
  const html = renderToStaticMarkup(createElement(Nav))
  for (const href of ['/zh#compress', '/zh/guides?topic=images#tips', 'https://docs.example/help']) expect(html).toContain(`href="${href}"`)
  expect(html).not.toContain('不可用价格')
  expect(html).not.toContain('#examples')
})

it('实际页脚只替换资源链接，仍保留政策与语言入口', () => {
  state.pathname = '/zh'
  getContent('zh').footerLinks = [
    { href: '/#compress', label: '压缩入口' },
    { href: '/guides#tips', label: '工具指南' },
    { href: '/sign-in', label: '不可用登录' },
    { href: 'mailto:help@example.com', label: '外部支持' },
  ]
  const html = renderToStaticMarkup(createElement(Footer))
  expect(html).toContain('href="/zh#compress"')
  expect(html).toContain('href="/zh/guides#tips"')
  expect(html).toContain('href="mailto:help@example.com"')
  expect(html).not.toContain('不可用登录')
  expect(html).toContain('href="/zh/privacy-policy"')
  expect(html).toContain('href="/zh/terms-of-service"')
  expect(html).toContain('hrefLang="en"')
})

it('空链接数组可隐藏资源和导航，不影响公共控件', () => {
  getContent('en').navigationLinks = []
  getContent('en').footerLinks = []
  expect(renderToStaticMarkup(createElement(Nav))).not.toContain('#examples')
  const html = renderToStaticMarkup(createElement(Footer))
  expect(html).not.toContain('href="/guides"')
  expect(html).toContain('href="/privacy-policy"')
  expect(html).toContain('hrefLang="zh"')
})

it('可复用 Cookie 设置按钮派发真实同意事件', () => {
  const target = new EventTarget()
  vi.stubGlobal('window', target)
  const listener = vi.fn()
  target.addEventListener(CONSENT_OPEN_EVENT, listener)
  // 无状态控件的真实点击回调；不以替身事件证明接线。
  CookieSettingsButton().props.onClick()
  expect(listener).toHaveBeenCalledOnce()
})

it('站内链接切换到当前语言，查询与锚点完整保留，外链不加前缀', () => {
  expect(siteLinkHref('/zh/guides?topic=images#tips', 'en')).toBe('/guides?topic=images#tips')
  expect(siteLinkHref('/guides?topic=images#tips', 'zh')).toBe('/zh/guides?topic=images#tips')
  expect(siteLinkHref('#compress', 'zh')).toBe('/zh#compress')
  expect(siteLinkHref('/pricing?plan=one#buy', 'zh')).toBeUndefined()
  expect(siteLinkHref('https://docs.example/zh/help?x=1#tip', 'zh')).toBe('https://docs.example/zh/help?x=1#tip')
  expect(siteLinkHref('//cdn.example/help', 'zh')).toBe('//cdn.example/help')
  expect(siteLinkHref('mailto:help@example.com', 'zh')).toBe('mailto:help@example.com')
})

it('显式首页行动目标优先于自定义/视频默认值，不擅自附加视频风格', () => {
  siteUi.Home = () => null
  expect(homeActionHref({ homeAction: '/#compress' }, 'zh', 'dance')).toBe('/zh#compress')
  siteUi.Home = undefined
  vi.stubGlobal('__APPLICATION_MODE__', 'full')
  expect(homeActionHref({ homeAction: '/guides?topic=images#tips' }, 'en', 'dance')).toBe('/guides?topic=images#tips')
})

it('自定义工具未设置行动目标时双模式均回首页，不能猜测 #create', () => {
  siteUi.Home = () => null
  expect(homeActionHref({}, 'en', 'dance')).toBe('/')
  vi.stubGlobal('__APPLICATION_MODE__', 'full')
  expect(homeActionHref({}, 'zh', 'dance')).toBe('/zh')
})

it('默认视频静态模式不输出行动入口，完整模式保留双语锚点和风格预选', () => {
  expect(homeActionHref({}, 'en')).toBeUndefined()
  vi.stubGlobal('__APPLICATION_MODE__', 'full')
  expect(homeActionHref({}, 'en')).toBe('/#create')
  expect(homeActionHref({}, 'zh')).toBe('/zh#create')
  expect(homeActionHref({}, 'en', 'dance & pose')).toBe('/?style=dance%20%26%20pose#create')
  expect(homeActionHref({}, 'zh', 'dance')).toBe('/zh?style=dance#create')
})

it('明确设置为静态不可用页面时不静默替换成另一个行动目标', () => {
  siteUi.Home = () => null
  expect(homeActionHref({ homeAction: '/pricing' }, 'zh')).toBeUndefined()
})
