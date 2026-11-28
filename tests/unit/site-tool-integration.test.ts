import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, HeadContent, Outlet, RouterProvider } from '@tanstack/react-router'
import type { NavigateOptions } from '@tanstack/react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Locale } from '../../src/config/site'
import { toolContent } from '../fixtures/site-tool-content'

const session = vi.hoisted(() => ({ useSession: vi.fn() }))
// 只模拟外部会话边界；路由匹配、页面、布局、文案和地址规则全部参与。
vi.mock('../../src/lib/session', () => ({ useSession: session.useSession }))

beforeEach(() => {
  vi.resetModules()
  vi.stubGlobal('__APPLICATION_MODE__', 'static')
  vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'workers', siteUrl: 'https://tool.example', apiUrl: null })
  session.useSession.mockReset().mockImplementation(() => { throw new Error('static tool requested a session') })
})
afterEach(() => vi.unstubAllGlobals())

/** 使用真实内存路由执行组件和 head，避免仅分别渲染正文与政策工厂。 */
async function setup(consent = false) {
  const { site } = await import('../../src/config/site')
  Object.assign(site.analytics, { googleTagId: consent ? 'GT-EXAMPLE' : '', ga4Id: '', clarityId: '' })
  const i18n = await import('../../src/lib/i18n')
  await Promise.all([i18n.loadContent('en'), i18n.loadContent('zh')])
  for (const locale of ['en', 'zh'] as const) Object.assign(i18n.getContent(locale), toolContent(i18n.getContent(locale), locale))
  const { siteUi } = await import('../../src/content/site-ui')
  const { toolSiteUi } = await import('../fixtures/site-tool')
  expect((await import('../../src/lib/consent')).CONSENT_REQUIRED).toBe(consent)
  Object.assign(siteUi, toolSiteUi)
  const [{ Route: layout }, { Route: home }, { Route: privacy }, { Route: guides }] = await Promise.all([
    import('../../src/routes/{-$locale}/route'), import('../../src/routes/{-$locale}/index'),
    import('../../src/routes/{-$locale}/privacy-policy'), import('../../src/routes/{-$locale}/guides'),
  ])
  // 三个真实 head 只读取 params；显式投影输入，避免把生成路由树的上下文泛型带入最小测试树。
  type HeadParams = { params: { locale?: string } }
  const homeHead = home.options.head! as (context: HeadParams) => ReturnType<NonNullable<typeof home.options.head>>
  const privacyHead = privacy.options.head! as (context: HeadParams) => ReturnType<NonNullable<typeof privacy.options.head>>
  const guidesHead = guides.options.head! as (context: HeadParams) => ReturnType<NonNullable<typeof guides.options.head>>
  const root = createRootRoute({ component: () => createElement('div', null, createElement(HeadContent), createElement(Outlet)) })
  const localeRoute = createRoute({ getParentRoute: () => root, path: '{-$locale}', component: layout.options.component })
  const children = [
    createRoute({ getParentRoute: () => localeRoute, path: '/', component: home.options.component, head: ({ params }) => homeHead({ params }) }),
    createRoute({ getParentRoute: () => localeRoute, path: 'privacy-policy', component: privacy.options.component, head: ({ params }) => privacyHead({ params }) }),
    createRoute({ getParentRoute: () => localeRoute, path: 'guides', component: guides.options.component, head: ({ params }) => guidesHead({ params }) }),
  ]
  const tree = root.addChildren([localeRoute.addChildren(children)])
  async function render(path: string) {
    const router = createRouter({ routeTree: tree, history: createMemoryHistory({ initialEntries: [path] }), isServer: true })
    await router.load()
    return { html: renderToStaticMarkup(createElement(RouterProvider, { router })), router }
  }
  return { render, i18n, siteUi, home }
}

it.each(['en', 'zh'] as const)('真实路由将 %s 工具首页与指南、定制政策装进同一外壳', async locale => {
  const { render } = await setup()
  const prefix = locale === 'zh' ? '/zh' : ''
  const expectedTitle = locale === 'zh' ? '浏览器图片工具示例' : 'Browser image tool example'
  const description = locale === 'zh' ? '仅演示本地文件选择，不执行压缩，也不上传图片。' : 'A local file selection example; no compression or image upload.'
  const expectedPrivacy = locale === 'zh' ? '本地图片隐私说明' : 'Local image privacy'
  const home = await render(prefix || '/')
  const privacy = await render(`${prefix}/privacy-policy`)
  const guides = await render(`${prefix}/guides`)
  for (const html of [home.html, privacy.html, guides.html]) {
    expect(html).toContain('data-tool-nav="true"')
    expect(html).toContain('data-tool-footer="true"')
    expect(html).toContain(`href="${prefix || "/"}#local-tool"`)
    expect(html).toContain(`href="${prefix}/privacy-policy"`)
    expect(html).toContain('hrefLang="en"')
    expect(html).toContain('hrefLang="zh"')
    expect(html).not.toContain('#examples')
    expect(html).not.toContain('#features')
    expect(html).not.toContain('#create')
    expect(html).not.toContain('/pricing')
  }
  expect(home.html).toContain(`<h1>${expectedTitle}</h1>`)
  expect(home.html).toContain('type="file"')
  expect(home.html).toContain('class="site-tool-example"')
  expect(home.html).toContain(`<title>${expectedTitle}</title>`)
  expect(home.html).toContain(`name="description" content="${description}"`)
  expect(home.html).toContain(`rel="canonical" href="https://tool.example${prefix || '/'}"`)
  expect(home.html).toContain('hrefLang="zh" href="https://tool.example/zh"')
  expect(home.html).toContain('"@type":"WebPage"')
  expect(home.html).not.toContain('VideoObject')
  expect(home.html).not.toContain('AggregateOffer')
  expect(privacy.html).toContain(`<h1 class="font-display text-5xl">${expectedPrivacy}</h1>`)
  expect(privacy.html).toContain(`<p>${description}</p>`)
  expect(privacy.html).toContain(`href="${locale === 'zh' ? '' : '/zh'}/privacy-policy"`)
  expect(guides.html).toContain(locale === 'zh' ? '工具使用说明' : 'Tool usage guides')
  expect(guides.html).toContain(locale === 'zh' ? '本地工具示例说明' : 'Local tool example notes')
  expect(session.useSession).not.toHaveBeenCalled()
})

it.each([false, true])('定制外壳按真实统计配置保留 Cookie 设置入口：%s', async enabled => {
  const { render, i18n } = await setup(enabled)
  for (const path of ['/', '/zh/privacy-policy']) {
    const locale: Locale = path.startsWith('/zh') ? 'zh' : 'en'
    const { html } = await render(path)
    expect(html.includes(i18n.getContent(locale).consent.settings)).toBe(enabled)
  }
})

it('完整模式保留工具外壳，同时显式显示维护、会话故障和支持入口', async () => {
  const { render } = await setup()
  vi.stubGlobal('__APPLICATION_MODE__', 'full')
  session.useSession.mockReturnValue({ user: null, identityEpoch: 0, status: 'error', error: new Error('session unavailable'), stale: false,
    config: { notice: { maintenance: true, announcement: { zh: '', en: '' } } }, refreshing: false, refresh: vi.fn() })
  const { html } = await render('/zh')
  expect(html).toContain('data-tool-nav="true"')
  expect(html).toContain('data-tool-footer="true"')
  expect(html).toContain('data-testid="maintenance-notice"')
  expect(html).toContain('data-testid="session-failure"')
  expect(html).toContain('href="/zh/contact"')
})

it('已配置首页抛错时保留原错误，不能把部署损坏伪装成默认首页', async () => {
  const { home, siteUi } = await setup()
  const failure = new Error('example tool entry failed')
  // 错误示范：不能 catch 定制入口异常后返回默认视频首页。
  siteUi.Home = () => { throw failure }
  expect(() => renderToStaticMarkup(createElement(home.options.component!))).toThrow(failure)
})

it.each(['en', 'zh'] as const)('真实页脚的%s查询及锚点链接可预加载目标路由', async locale => {
  const { i18n } = await setup()
  const { Footer } = await import('../../src/components/Footer')
  const homePath = locale === 'zh' ? '/zh' : '/'
  const guidesPath = locale === 'zh' ? '/zh/guides' : '/guides'
  const href = `${guidesPath}?topic=images#tips`
  i18n.getContent(locale).footerLinks = [{ href: '/guides?topic=images#tips', label: 'Tool guide' }]
  const loader = vi.fn(() => 'preloaded guide')
  const root = createRootRoute({ component: Outlet })
  const home = createRoute({ getParentRoute: () => root, path: homePath, component: Footer })
  const guides = createRoute({ getParentRoute: () => root, path: guidesPath, loader })
  const router = createRouter({ routeTree: root.addChildren([home, guides]), isServer: true,
    history: createMemoryHistory({ initialEntries: [homePath] }), defaultPreload: 'intent' })
  try {
    await router.load()
    // 从真实Link的SSR装配捕获参数；仅mock成a会漏掉完整to无法匹配预加载路由的问题。
    const build = vi.spyOn(router, 'buildLocation')
    const html = renderToStaticMarkup(createElement(RouterProvider, { router }))
    expect(html).toContain(`href="${href}"`)
    // spy的泛型默认读取全局路由注册；此处参数实际来自上面创建的隔离路由树。
    const options = build.mock.calls.map(([options]) => options as NavigateOptions<typeof router>)
      .find(options => options.href === href || options.to === href)
    expect(options).toBeDefined()
    const matches = await router.preloadRoute(options!)
    expect(matches?.some(match => match.routeId === guides.id)).toBe(true)
    expect(loader).toHaveBeenCalledOnce()
    expect(router.state.location.pathname).toBe(homePath)
  } finally { router.history.destroy() }
})
