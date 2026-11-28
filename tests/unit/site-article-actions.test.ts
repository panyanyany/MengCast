import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { Route as ArticleRoute } from '../../src/routes/{-$locale}/$slug'
import { Route as CheckoutRoute } from '../../src/routes/{-$locale}/checkout/success'
import { site } from '../../src/config/site'
import { siteUi } from '../../src/content/site-ui'
import { getContent, loadContent } from '../../src/lib/i18n'

const state = vi.hoisted(() => ({ pathname: '/', withStyle: false, sessionStatus: 'loading' }))
// 只替换路由和会话边界，文章、双语文案及行动地址规则使用真实实现。
vi.mock('@tanstack/react-router', async () => {
  const { ARTICLES: articles, site: config } = await import('../../src/config/site')
  return {
    createFileRoute: () => (options: unknown) => ({
      options,
      useLoaderData: () => ({ article: { ...articles[0], style: state.withStyle ? config.styles[0].id : undefined } }),
      useSearch: () => ({ order: 'order-123' }),
    }),
    useRouterState: ({ select }: { select: (state: unknown) => unknown }) => select({ location: { pathname: state.pathname } }),
    Link: ({ to, children, params: _params, ...props }: { to: string; children: ReactNode; params: unknown }) => createElement('a', { href: to, ...props }, children),
  }
})
vi.mock('../../src/lib/session', () => ({
  useSession: () => ({
    user: null, identityEpoch: 0, status: state.sessionStatus, stale: false, refreshing: false,
    error: state.sessionStatus === 'error' ? new Error('session unavailable') : null,
    refresh: async () => {},
  }),
}))

const originalHome = siteUi.Home
const originals = new Map<string, ReturnType<typeof getContent>['homeAction']>()
beforeAll(async () => {
  await Promise.all([loadContent('en'), loadContent('zh')])
  for (const locale of ['en', 'zh'] as const) originals.set(locale, getContent(locale).homeAction)
})
beforeEach(() => {
  state.pathname = '/'
  state.withStyle = false
  state.sessionStatus = 'loading'
  siteUi.Home = undefined
  for (const locale of ['en', 'zh'] as const) getContent(locale).homeAction = undefined
  vi.stubGlobal('__APPLICATION_MODE__', 'static')
})
afterEach(() => {
  siteUi.Home = originalHome
  for (const locale of ['en', 'zh'] as const) getContent(locale).homeAction = originals.get(locale)
  vi.unstubAllGlobals()
})

it.each([
  ['en', '/'], ['zh', '/zh'],
] as const)('自定义静态工具文章可回到对应语言首页：%s', (locale, href) => {
  state.pathname = locale === 'zh' ? '/zh/guides' : '/guides'
  siteUi.Home = () => null
  const html = renderToStaticMarkup(createElement(ArticleRoute.options.component!))
  expect(html).toContain(`href="${href}" class="btn-primary shrink-0"`)
  expect(html).toContain('prose-article')
  expect(html).not.toContain('#create')
})

it('文章显式行动目标优先于风格参数，并按中文路径解析', () => {
  state.pathname = '/zh/guides'
  state.withStyle = true
  siteUi.Home = () => null
  getContent('zh').homeAction = '/#compress'
  const html = renderToStaticMarkup(createElement(ArticleRoute.options.component!))
  expect(html).toContain('href="/zh#compress" class="btn-primary shrink-0"')
  expect(html).not.toContain('?style=')
  expect(html).not.toContain('#create')
})

it('明确行动地址在静态不可用时隐藏文章按钮，不猜测其它目标', () => {
  siteUi.Home = () => null
  getContent('en').homeAction = '/pricing'
  const html = renderToStaticMarkup(createElement(ArticleRoute.options.component!))
  expect(html).not.toContain('btn-primary shrink-0')
  expect(html).toContain('prose-article')
})

it('默认静态视频文章保持没有生成操作', () => {
  expect(renderToStaticMarkup(createElement(ArticleRoute.options.component!))).not.toContain('btn-primary shrink-0')
})

it.each(['en', 'zh'] as const)('默认完整视频文章保留风格预选：%s', locale => {
  vi.stubGlobal('__APPLICATION_MODE__', 'full')
  state.pathname = locale === 'zh' ? '/zh/guides' : '/guides'
  state.withStyle = true
  // 风格取当前站点，独立 URL 预期不调用地址 helper，也不依赖模板品牌。
  const href = `${locale === 'zh' ? '/zh' : '/'}?style=${encodeURIComponent(site.styles[0].id)}#create`
  const html = renderToStaticMarkup(createElement(ArticleRoute.options.component!))
  expect(html).toContain(`href="${href}" class="btn-primary shrink-0"`)
})

it.each(['loading', 'error', 'anonymous'])('付款回跳页保留可达的会话状态：%s', status => {
  vi.stubGlobal('__APPLICATION_MODE__', 'full')
  state.pathname = '/zh/checkout/success'
  state.sessionStatus = status
  siteUi.Home = () => null
  const html = renderToStaticMarkup(createElement(CheckoutRoute.options.component!))
  const c = getContent('zh')
  expect(html).toContain('order-123')
  expect(html).toContain(status === 'loading' ? c.checkout.pendingTitle : status === 'error' ? c.common.loadFailed : c.common.signInRequired)
  if (status === 'error') expect(html).toContain('data-testid="checkout-session-failure"')
  expect(html).not.toContain('#create')
})
