import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { Route as ArticleRoute } from '../../src/routes/{-$locale}/$slug'
import { Route as GuidesRoute } from '../../src/routes/{-$locale}/guides'
import { Faq } from '../../src/components/Faq'
import { ARTICLES } from '../../src/config/site'
import { loadContent } from '../../src/lib/i18n'

const state = vi.hoisted(() => ({ pathname: '/' }))
vi.mock('@tanstack/react-router', async () => {
  const { ARTICLES: articles } = await import('../../src/config/site')
  return {
    createFileRoute: () => (options: unknown) => ({ options, useLoaderData: () => ({ article: articles[0] }) }),
    useRouterState: ({ select }: { select: (state: unknown) => unknown }) => select({ location: { pathname: state.pathname } }),
    Link: ({ to, children, params: _params, ...props }: { to: string; children: unknown; params: unknown }) => createElement('a', { href: to, ...props }, children as string),
  }
})
afterEach(() => vi.unstubAllGlobals())
beforeAll(async () => { await Promise.all([loadContent('en'), loadContent('zh')]) })

it.each(['/', '/zh'])('静态文章保留正文、文章导航，去掉生成操作和支持表单：%s', pathname => {
  vi.stubGlobal('__APPLICATION_MODE__', 'static')
  state.pathname = pathname
  const html = renderToStaticMarkup(createElement(ArticleRoute.options.component!))
  expect(html).toContain('prose-article')
  expect(html).toContain(`${pathname === '/zh' ? '/zh' : ''}/guides`)
  expect(html).not.toContain('#create')
  expect(renderToStaticMarkup(createElement(Faq))).toBe('')
  const guides = renderToStaticMarkup(createElement(GuidesRoute.options.component!))
  for (const article of ARTICLES) expect(guides).toContain(`/${article.slug}`)
})

it('完整模式保留文章生成CTA和FAQ联系入口', () => {
  vi.stubGlobal('__APPLICATION_MODE__', 'full')
  state.pathname = '/'
  expect(renderToStaticMarkup(createElement(ArticleRoute.options.component!))).toContain('href="/#create"')
  expect(renderToStaticMarkup(createElement(Faq))).toContain('href="/contact"')
})
