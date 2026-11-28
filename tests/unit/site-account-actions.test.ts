import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { ShareView } from '../../src/shared/contracts'
import { siteUi } from '../../src/content/site-ui'
import { getContent, loadContent } from '../../src/lib/i18n'
import { Route as DashboardRoute } from '../../src/routes/{-$locale}/dashboard/route'
import { Route as ShareRoute } from '../../src/routes/{-$locale}/v.$shareId'

const state = vi.hoisted(() => ({
  pathname: '/dashboard',
  share: { state: 'missing' } as ShareView,
  sessionStatus: 'authenticated',
}))
// 只替换路由、会话等系统边界；实际页面、双语文案、站点入口及链接解析共同参与。
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: object) => ({ options, useLoaderData: () => ({ share: state.share }) }),
  useRouterState: ({ select }: { select: (state: unknown) => unknown }) => select({ location: { pathname: state.pathname } }),
  Link: ({ to, children, params: _params, ...props }: { to: string; children: ReactNode; params: unknown }) => createElement('a', { href: to, ...props }, children),
  Outlet: () => createElement('p', null, 'account outlet'),
}))
vi.mock('../../src/lib/session', () => ({ useSession: () => ({
  user: state.sessionStatus === 'authenticated' ? { id: 'user-1', email: 'owner@example.com', credits: 12 } : null,
  status: state.sessionStatus, config: null, identityEpoch: 0, refresh: vi.fn(),
}) }))

const originalHome = siteUi.Home
const originalActions = new Map<string, string | undefined>()
beforeAll(async () => {
  await Promise.all([loadContent('en'), loadContent('zh')])
  for (const locale of ['en', 'zh'] as const) originalActions.set(locale, getContent(locale).homeAction)
})
beforeEach(() => {
  siteUi.Home = undefined
  // 默认视频入口与工具入口分别设定前提，结束后恢复派生站点的真实配置。
  for (const locale of ['en', 'zh'] as const) getContent(locale).homeAction = undefined
  state.pathname = '/dashboard'
  state.sessionStatus = 'authenticated'
  state.share = { state: 'ok', id: 'abcdefghijklmnop', videoUrl: '/media/shares/abcdefghijklmnop/video', posterUrl: null,
    durationSeconds: 5, createdAt: '2026-11-14', expiresAt: null }
  vi.stubGlobal('__APPLICATION_MODE__', 'full')
  vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'workers', siteUrl: 'https://example.com', apiUrl: 'https://example.com', relativeApi: true })
})
afterEach(() => {
  siteUi.Home = originalHome
  for (const locale of ['en', 'zh'] as const) getContent(locale).homeAction = originalActions.get(locale)
  vi.unstubAllGlobals()
})

/** 从实际输出读取有指定文案的链接，预期 URL 不从被测解析函数推导。 */
function actionHref(html: string, label: string) {
  const anchor = [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].find(match => match[2]!.includes(label))
  return anchor?.[1]?.match(/href="([^"]*)"/)?.[1]
}

const renderDashboard = () => renderToStaticMarkup(createElement(DashboardRoute.options.component!))
const renderShare = () => renderToStaticMarkup(createElement(ShareRoute.options.component!))

it.each([
  ['en', '/dashboard', '/#create'],
  ['zh', '/zh/dashboard', '/zh#create'],
] as const)('默认完整视频站保留%s账户和分享创建入口及原文案', (locale, pathname, expected) => {
  state.pathname = pathname
  const c = getContent(locale)
  const account = renderDashboard()
  expect.soft(actionHref(account, c.dashboard.newVideo)).toBe(expected)
  expect(account).toContain('owner@example.com')
  expect(account).toContain('account outlet')
  const share = renderShare()
  expect.soft(actionHref(share, c.share.cta)).toBe(expected)
  expect(share).toContain('data-testid="share-video"')
  expect(share).toContain(`href="${locale === 'zh' ? '/zh/report' : '/report'}?content=`)
})

it.each([
  ['en', '/dashboard', '/'],
  ['zh', '/zh/dashboard', '/zh'],
] as const)('自定义工具未设置目标时%s账户和正常分享回站点首页', (locale, pathname, expected) => {
  siteUi.Home = () => null
  state.pathname = pathname
  const c = getContent(locale)
  // 错误示范：正文已换成工具，账户和分享却仍跳 #create，会落到不存在的视频区块。
  expect.soft(actionHref(renderDashboard(), c.dashboard.newVideo)).toBe(expected)
  expect.soft(actionHref(renderShare(), c.share.cta)).toBe(expected)
})

it.each([
  ['en', '/dashboard', '/#compress'],
  ['zh', '/zh/dashboard', '/zh#compress'],
] as const)('显式工具目标用于%s账户、正常及所有失效分享分支', (locale, pathname, expected) => {
  siteUi.Home = () => null
  state.pathname = pathname
  const c = getContent(locale)
  c.homeAction = '/#compress'
  expect.soft(actionHref(renderDashboard(), c.dashboard.newVideo)).toBe(expected)
  expect.soft(actionHref(renderShare(), c.share.cta)).toBe(expected)
  for (const gone of ['missing', 'expired', 'removed'] as const) {
    state.share = { state: gone }
    const html = renderShare()
    expect.soft(actionHref(html, c.share.cta)).toBe(expected)
    expect(html).toContain(`data-state="${gone}"`)
    expect(html).not.toContain('data-testid="share-video"')
  }
})

it('静态不可用目标不输出无href假按钮，分享状态内容仍保留', () => {
  siteUi.Home = () => null
  vi.stubGlobal('__APPLICATION_MODE__', 'static')
  getContent('en').homeAction = '/pricing'
  const c = getContent('en')
  expect.soft(renderDashboard()).not.toContain(c.dashboard.newVideo)
  expect.soft(renderShare()).not.toContain(c.share.cta)
  state.share = { state: 'expired' }
  const html = renderShare()
  expect.soft(html).not.toContain(c.share.cta)
  expect(html).toContain('data-testid="share-gone"')
})

it('默认静态模式不泄露完整视频创建入口，显式目标仍可覆盖视频默认值', () => {
  vi.stubGlobal('__APPLICATION_MODE__', 'static')
  const c = getContent('en')
  expect(renderDashboard()).not.toContain(c.dashboard.newVideo)
  expect(renderShare()).not.toContain(c.share.cta)
  state.share = { state: 'missing' }
  expect(renderShare()).not.toContain(c.share.cta)
  vi.stubGlobal('__APPLICATION_MODE__', 'full')
  c.homeAction = '/#start'
  expect(actionHref(renderDashboard(), c.dashboard.newVideo)).toBe('/#start')
  expect(actionHref(renderShare(), c.share.cta)).toBe('/#start')
})

it.each(['anonymous', 'error'])('账户%s状态仍阻止账户内容和创建入口', status => {
  state.sessionStatus = status
  const c = getContent('en')
  const html = renderDashboard()
  expect(html).not.toContain(c.dashboard.newVideo)
  expect(html).not.toContain('account outlet')
  expect(html).toContain(status === 'anonymous' ? c.common.signInRequired : c.common.loadFailed)
})
