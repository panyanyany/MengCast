import { createMemoryHistory, createRouter, isNotFound } from '@tanstack/react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { routeTree } from '../../src/routeTree.gen'
import { site } from '../../src/config/site'

afterEach(() => vi.unstubAllGlobals())

// 使用实际路由树和内存history执行客户端导航，不替换根beforeLoad或自行模拟匹配规则。
it('静态客户端可在双语正文间导航，后端页面始终进入404', async () => {
  vi.stubGlobal('__APPLICATION_MODE__', 'static')
  vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'workers', siteUrl: 'https://static.example', apiUrl: 'https://static.example', relativeApi: true })
  const history = createMemoryHistory({ initialEntries: ['/'] })
  const router = createRouter({ context: { consentDefault: 'denied' }, routeTree, history, isServer: false, origin: 'http://localhost' })
  try {
    await router.load()
    expect(router.state.matches.every(match => match.status === 'success')).toBe(true)
    for (const path of ['/zh/guides', `/${site.articles[0]!.slug}`, '/pricing', '/zh/sign-in', '/admin', '/dashboard', '/ja/guides']) {
      await router.navigate({ to: path })
      await router.load()
      expect(router.state.matches.some(match => isNotFound(match.error)), path).toBe(!['/zh/guides', `/${site.articles[0]!.slug}`].includes(path))
    }
  } finally { history.destroy() }
})
