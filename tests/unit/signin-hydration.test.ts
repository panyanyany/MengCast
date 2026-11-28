import { createElement, type ReactNode } from 'react'
import { renderToString, renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { Route } from '../../src/routes/{-$locale}/sign-in'
import { ErrorText } from '../../src/components/ui'
import { en as english } from '../../src/content/en'
import { site } from '../../src/config/site'

const en = english(site)

const state = vi.hoisted(() => ({ search: {} as { error?: string } }))
// 仅装配路由与会话；真实登录组件、React首帧及错误文案白名单参与回归。
vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react')
  return { createFileRoute: () => (options: object) => ({ options, useSearch: () => state.search }),
    useNavigate: () => vi.fn(), Link: ({ children }: { children: ReactNode }) => createElement('span', null, children) }
})
// Vitest会提升mock工厂；闭包延迟到组件渲染时读取已初始化的en。
vi.mock('../../src/lib/i18n', () => ({ useContent: () => en, useLocalePath: () => (path: string) => path }))
vi.mock('../../src/lib/session', () => ({ useSession: () => ({ user: null, identityEpoch: 0, status: 'anonymous', loading: false,
  config: { devLogin: false, googleClientId: null }, refresh: vi.fn(), stale: false, refreshing: false }) }))
afterEach(() => { state.search = {} })

it.each(['__proto__', 'constructor', 'toString', 'oauth_state'])('静态无query页面与含%s的登录首帧相同，不在水合首帧插alert', error => {
  const render = () => renderToString(createElement(Route.options.component!))
  state.search = {}; const staticHtml = render()
  state.search = { error }
  expect(render()).toBe(staticHtml)
  expect(staticHtml).not.toContain('role="alert"')
})
it.each(['__proto__', 'constructor', 'toString'])('挂载后错误展示仍拒绝原型属性码：%s', code => {
  const html = renderToStaticMarkup(createElement(ErrorText, { code }))
  expect(html).toContain(en.errors.internal_error)
  expect(html).toContain('role="alert"')
})
it('已知oauth_state仍展示专用文案', () => {
  expect(renderToStaticMarkup(createElement(ErrorText, { code: 'oauth_state' }))).toContain(en.errors.oauth_state)
})
