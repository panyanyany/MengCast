import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { LanguageLinks } from '../../src/components/Nav'
import { loadContent } from '../../src/lib/i18n'

const snapshot = vi.hoisted(() => ({ pathname: '/article', searchStr: '' }))

// 模拟静态HTML序列化的路由快照，不能拿它代替实际地址栏。
vi.mock('@tanstack/react-router', () => ({
  useRouterState: ({ select }: { select(state: { location: { pathname: string; searchStr: string } }): unknown }) =>
    select({ location: snapshot }),
  useNavigate: () => vi.fn(),
}))
beforeAll(async () => { await loadContent('en') })
afterEach(() => {
  vi.unstubAllGlobals()
  snapshot.searchStr = ''
})

it('语言链接首帧仍是可抓取的静态路径，不读浏览器query或hash', () => {
  vi.stubGlobal('location', { search: '?ref=e2e', hash: '#step-2' })
  const html = renderToStaticMarkup(createElement(LanguageLinks))
  expect(html).toContain('href="/zh/article"')
  expect(html).not.toContain('?ref=')
})
it.each([
  ['?ref=e2e', '#step-2'],
  ['?tag=a%2Bb&tag=%E4%B8%AD&empty=', '#step-2'],
  ['', '#step-2'],
])('静态首帧不受浏览器地址影响：%s %s', (search, hash) => {
  vi.stubGlobal('window', { location: { search, hash } })
  const html = renderToStaticMarkup(createElement(LanguageLinks))
  // 服务端快照不读 window，也不附加事件才能修正的陈旧参数。
  expect(html).toContain('href="/zh/article"')
  expect(html).toContain('hrefLang="zh"')
  expect(html).toContain('lang="zh-CN"')
  expect(html).not.toContain(search || hash)
})

it('动态SSR保留自身路由查询，不从浏览器读取其它地址', () => {
  snapshot.searchStr = '?ref=server&empty='
  vi.stubGlobal('window', { location: { search: '?ref=browser', hash: '#browser' } })
  const html = renderToStaticMarkup(createElement(LanguageLinks))
  expect(html).toContain('href="/zh/article?ref=server&amp;empty="')
  expect(html).not.toContain('browser')
})
