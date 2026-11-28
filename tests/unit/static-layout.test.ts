import { createElement, type ComponentType, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { parse, type DefaultTreeAdapterMap } from 'parse5'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { Nav } from '../../src/components/Nav'
import { Footer, SupportButton } from '../../src/components/Footer'
import { site } from '../../src/config/site'
import { Route } from '../../src/routes/__root'
import { loadContent } from '../../src/lib/i18n'
import { SessionProvider, useSession } from '../../src/lib/session'

const state = vi.hoisted(() => ({ pathname: '/' }))
vi.mock('@tanstack/react-router', () => ({
  createRootRouteWithContext: () => (options: unknown) => ({ options, useRouteContext: () => ({ consentDefault: 'denied' }) }),
  notFound: () => ({ isNotFound: true }),
  useRouterState: ({ select }: { select: (state: unknown) => unknown }) => select({ location: { pathname: state.pathname, searchStr: '' } }),
  useNavigate: () => vi.fn(),
  Link: ({ to, children, params: _params, ...props }: { to: string; children: ReactNode; params: unknown }) => createElement('a', { href: to, ...props }, children),
  useRouter: () => ({ options: { ssr: { nonce: 'test-nonce' } } }),
  HeadContent: () => createElement('meta', { name: 'head-marker' }),
  Scripts: () => null,
  Outlet: () => null,
}))
afterEach(() => vi.unstubAllGlobals())
beforeEach(() => vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'workers',siteUrl: 'https://example.com',apiUrl: null }))
beforeAll(async () => { await Promise.all([loadContent('en'), loadContent('zh')]) })

it.each(['/', '/zh'])('静态导航页脚没有后端入口且无需会话：%s', (pathname) => {
  vi.stubGlobal('__APPLICATION_MODE__', 'static')
  state.pathname = pathname
  const html = renderToStaticMarkup(createElement('div', null, createElement(Nav), createElement(Footer), createElement(SupportButton)))
  for (const path of ['/pricing', '/sign-in', '/contact', '/report', '/refund-policy']) expect(html).not.toContain(`href="${pathname === '/zh' ? '/zh' : ''}${path}"`)
  expect(html).toContain('mailto:')
  expect(html).toContain('privacy-policy')
})

it('完整模式保留动态导航与会话提供器，静态不挂载提供器', () => {
  vi.stubGlobal('__APPLICATION_MODE__', 'full')
  state.pathname = '/'
  expect(renderToStaticMarkup(createElement(SessionProvider, null, createElement(Nav)))).toContain('href="/pricing"')
  // shellComponent由Start扩展注册；单元环境只加载Router类型，显式说明测试读取的扩展。
  const shell = (Route.options as typeof Route.options & { shellComponent: ComponentType<{ children?: ReactNode }> }).shellComponent
  const SessionProbe = () => { useSession(); return createElement('span', null, 'session available') }
  expect(renderToStaticMarkup(createElement(shell, null, createElement(SessionProbe)))).toContain('session available')
  vi.stubGlobal('__APPLICATION_MODE__', 'static')
  expect(() => renderToStaticMarkup(createElement(shell, null, createElement(SessionProbe)))).toThrow('useSession must be used inside SessionProvider')
})

it('根路由同时限制首访和客户端导航，完整模式交给原路由', async () => {
  const beforeLoad = Route.options.beforeLoad! as (context: { location: { pathname: string } }) => Promise<unknown>
  vi.stubGlobal('__APPLICATION_MODE__', 'static')
  for (const pathname of ['/sign-in', '/zh/pricing', '/admin', '/fr', '/zh/unknown']) {
    await expect(beforeLoad({ location: { pathname } })).rejects.toEqual({ isNotFound: true })
  }
  await expect(beforeLoad({ location: { pathname: '/zh/guides' } })).resolves.toBeUndefined()
  vi.stubGlobal('__APPLICATION_MODE__', 'full')
  await expect(beforeLoad({ location: { pathname: '/sign-in' } })).resolves.toBeUndefined()
})

const initialAnalytics = { ...site.analytics }
afterEach(() => { Object.assign(site.analytics, initialAnalytics) })

// 验证真实shell的React SSR输出，不能只查head数组：async脚本可能被React提前提升。
function rootHtml(pathname: string) {
  state.pathname = pathname
  const shell = (Route.options as typeof Route.options & { shellComponent: ComponentType<{ children?: ReactNode }> }).shellComponent
  return renderToStaticMarkup(createElement(shell, null, createElement('main', null, 'page content')))
}

// 按实际 DOM 顺序读取脚本，分别核对外链和初始化脚本，避免任意一个 nonce 让测试误通过。
function htmlScripts(html: string) {
  const scripts: DefaultTreeAdapterMap['element'][] = []
  function visit(node: DefaultTreeAdapterMap['node']) {
    if ('tagName' in node && node.tagName === 'script') scripts.push(node)
    if ('childNodes' in node) node.childNodes.forEach(visit)
  }
  visit(parse(html))
  return scripts
}

it.each(['static', 'full'])('%s 初始HTML先初始化同意再直接加载Google标签，空配置不加载', mode => {
  vi.stubGlobal('__APPLICATION_MODE__', mode)
  Object.assign(site.analytics, { googleTagId: 'GTM-TEST123', ga4Id: '' })
  const html = rootHtml('/')
  const source = 'https://www.googletagmanager.com/gtm.js?id=GTM-TEST123'
  const scripts = htmlScripts(html)
  const bootstrap = scripts.filter(script => !script.attrs.some(attr => attr.name === 'src')
    && script.childNodes.some(node => 'value' in node && node.value.includes("window.gtag('consent', 'default'")))
  const external = scripts.filter(script => script.attrs.some(attr => attr.name === 'src'
    && attr.value.startsWith('https://www.googletagmanager.com/gtm.js?id=')))
  expect(bootstrap).toHaveLength(1)
  expect(external).toHaveLength(1)
  for (const script of [bootstrap[0]!, external[0]!]) {
    expect(script.attrs).toContainEqual({ name: 'nonce', value: 'test-nonce' })
  }
  expect(external[0]!.attrs).toContainEqual({ name: 'src', value: source })
  expect(external[0]!.attrs).toContainEqual({ name: 'async', value: '' })
  // 错误示范：仅把外链放在 head 数组末尾，React 可能提升它；仅检查任意 nonce 也会漏掉另一个脚本的授权。
  expect(scripts.indexOf(bootstrap[0]!)).toBeLessThan(scripts.indexOf(external[0]!))
  expect(html).not.toContain('loadGoogleTag')
  expect(html).not.toContain("createElement('script')")
  Object.assign(site.analytics, { googleTagId: '' })
  expect(rootHtml('/')).not.toContain('gtm.js?id=')
})

it.each(['/admin', '/admin/', '/admin/users'])('初始后台HTML不输出新标签：%s', pathname => {
  Object.assign(site.analytics, { googleTagId: 'GTM-TEST123', ga4Id: '' })
  expect(rootHtml(pathname)).not.toContain('gtm.js?id=')
  expect(rootHtml(pathname)).not.toContain("window.gtag('consent', 'default'")
})
