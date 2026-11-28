import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { Route as LocaleRoute } from '../../src/routes/{-$locale}/route'
import { Route as RootRoute } from '../../src/routes/__root'
import { siteUi } from '../../src/content/site-ui'
import { getContent, loadContent } from '../../src/lib/i18n'

const state = vi.hoisted(() => ({ pathname: '/', outlet: null as ReactNode }))
const session = vi.hoisted(() => ({ useSession: vi.fn() }))
// 只模拟路由及会话边界，站点入口、公共布局和模板控件均使用真实实现。
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  createRootRouteWithContext: () => (options: unknown) => ({ options }),
  useRouterState: ({ select }: { select: (state: unknown) => unknown }) => select({ location: { pathname: state.pathname } }),
  useNavigate: () => vi.fn(),
  Outlet: () => state.outlet,
  Link: ({ to, children, params: _params, ...props }: { to: string; children: ReactNode; params: unknown }) => createElement('a', { href: to, ...props }, children),
}))
vi.mock('../../src/lib/session', () => ({ useSession: session.useSession, SessionProvider: ({ children }: { children: ReactNode }) => children }))

const originalUi = { ...siteUi }
beforeAll(async () => { await Promise.all([loadContent('en'), loadContent('zh')]) })
beforeEach(() => {
  vi.stubGlobal('__APPLICATION_MODE__', 'static')
  vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'workers', siteUrl: 'https://example.com', apiUrl: 'https://example.com', relativeApi: true })
  siteUi.Home = undefined
  siteUi.Nav = undefined
  siteUi.Footer = undefined
  state.pathname = '/'
  state.outlet = createElement('section', { id: 'page-content' }, 'Page content')
  session.useSession.mockReset()
  session.useSession.mockImplementation(() => { throw new Error('static page requested a session') })
})
afterEach(() => {
  siteUi.Home = originalUi.Home
  siteUi.Nav = originalUi.Nav
  siteUi.Footer = originalUi.Footer
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it.each(['/', '/zh/privacy-policy'])('静态默认外壳保留导航、页脚和语言链接且无需会话：%s', pathname => {
  state.pathname = pathname
  const html = renderToStaticMarkup(createElement(LocaleRoute.options.component!))
  expect(html).toContain('<header')
  expect(html).toContain('<footer')
  expect(html).toContain('id="page-content"')
  expect(html).toContain('hrefLang="zh"')
  expect(session.useSession).not.toHaveBeenCalled()
})

it.each(['/', '/zh', '/privacy-policy', '/zh/guides'])('首页和辅助页面使用同一个站点外壳：%s', pathname => {
  state.pathname = pathname
  siteUi.Home = () => createElement('div', null, 'Tool')
  siteUi.Nav = () => createElement('nav', { id: 'site-nav' }, 'Site navigation')
  siteUi.Footer = () => createElement('footer', { id: 'site-footer' }, 'Site footer')
  const html = renderToStaticMarkup(createElement(LocaleRoute.options.component!))
  expect(html).toContain('id="site-nav"')
  expect(html).toContain('id="site-footer"')
  expect(html).toContain('<main class="min-h-[60vh]"><section id="page-content"')
  expect(html).not.toContain('brand-name')
  expect(session.useSession).not.toHaveBeenCalled()
})

it.each(['Nav', 'Footer'] as const)('站点只替换 %s 时保留另一个模板组件', entry => {
  siteUi[entry] = () => createElement('aside', { id: 'custom-part' })
  const html = renderToStaticMarkup(createElement(LocaleRoute.options.component!))
  expect(html).toContain('id="custom-part"')
  expect(html).toContain(entry === 'Nav' ? '<footer' : '<header')
})

it('完整模式的定制外壳仍显示真实维护、会话错误和支持入口', () => {
  vi.stubGlobal('__APPLICATION_MODE__', 'full')
  state.pathname = '/zh'
  siteUi.Nav = () => createElement('nav', null, 'Site navigation')
  siteUi.Footer = () => createElement('footer', null, 'Site footer')
  session.useSession.mockReturnValue({ status: 'error', error: new Error('session unavailable'), stale: false,
    config: { notice: { maintenance: true, announcement: { zh: '临时公告', en: '' } } }, refreshing: false, refresh: vi.fn() })
  const html = renderToStaticMarkup(createElement(LocaleRoute.options.component!))
  expect(html).toContain('data-testid="session-failure"')
  expect(html).toContain('data-testid="maintenance-notice"')
  expect(html).toContain('临时公告')
  expect(html).toContain('href="/zh/contact"')
  expect(html).toContain(getContent('zh').support.label)
})

it('404 使用与普通页面一致的站点外壳', () => {
  siteUi.Nav = () => createElement('nav', { id: 'site-nav' })
  siteUi.Footer = () => createElement('footer', { id: 'site-footer' })
  const html = renderToStaticMarkup(createElement(RootRoute.options.notFoundComponent!))
  expect(html).toContain('id="site-nav"')
  expect(html).toContain('id="site-footer"')
  expect(html).toContain(getContent('en').common.notFoundTitle)
})

it.each(['Nav', 'Footer'] as const)('定制 %s 异常保留原错误，不静默使用默认组件', entry => {
  const failure = new Error(`custom ${entry} failed`)
  siteUi[entry] = () => { throw failure }
  expect(() => renderToStaticMarkup(createElement(LocaleRoute.options.component!))).toThrow(failure)
})

it('根错误页不再次调用已损坏的定制外壳，并记录原始故障', () => {
  const failure = new Error('custom shell failed')
  // 错误示范：错误页再次渲染坏导航会让同一异常逃出根错误边界。
  siteUi.Nav = () => { throw failure }
  siteUi.Footer = () => { throw failure }
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const ErrorComponent = RootRoute.options.errorComponent
  // 路由类型允许禁用错误页；测试需要已装配的真实错误组件，缺失时直接失败。
  if (!ErrorComponent) throw new Error('Root error component is not configured')
  const html = renderToStaticMarkup(createElement(ErrorComponent, { error: failure, reset: vi.fn() }))
  expect(html).toContain(getContent('en').common.errorTitle)
  expect(html).toContain('<header')
  expect(html).toContain('<footer')
  expect(html).not.toContain(failure.message)
  expect(log).toHaveBeenCalledWith(failure)
})
