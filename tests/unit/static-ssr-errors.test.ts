import { createElement, Suspense, use } from 'react'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, HeadContent, Outlet, Scripts, type RouteComponent } from '@tanstack/react-router'
import { attachRouterServerSsrUtils, normalizeSsrResponse } from '@tanstack/react-router/ssr/server'
import { renderStaticPage } from '../../src/build/static-render'
import { expect, it } from 'vitest'

/** 最近真实 SSR 接缝：同 Start 一样完成路由加载和注水，再执行构建 handler。 */
async function render(component: RouteComponent, path = '/') {
  const root = createRootRoute({
    component: () => createElement('html', null,
      createElement('head', null, createElement(HeadContent)),
      createElement('body', null, createElement(Suspense, { fallback: createElement('p', null, 'Pending') }, createElement(Outlet)), createElement(Scripts))),
    notFoundComponent: () => createElement('h1', null, 'Missing page'),
  })
  const home = createRoute({ getParentRoute: () => root, path: '/', component,
    loader: () => ({ marker: 'hydration-sentinel' }), head: () => ({ meta: [{ title: 'Static SSR fixture' }] }) })
  const router = createRouter({ routeTree: root.addChildren([home]), isServer: true,
    history: createMemoryHistory({ initialEntries: [path] }), ssr: { nonce: 'fixture-nonce' } })
  attachRouterServerSsrUtils({ router, manifest: undefined })
  await router.load()
  await router.serverSsr!.dehydrate()
  return renderStaticPage({ router, request: new Request(`https://fixture.example${path}`),
    responseHeaders: new Headers({ 'Content-Type': 'text/html', 'X-Fixture': 'kept' }) })
}

it.each(['synchronous', 'after-suspension'])('Suspense 内 %s 组件错误使预渲染失败，保留原异常', async timing => {
  const failure = new Error(`broken tool ${timing}`)
  // 错误示范：只记录 onError 并发送 fallback，会把损坏首页当成 HTTP 200 构建成功。
  const rejected = Promise.reject(failure)
  rejected.catch(() => {})
  const Broken = () => {
    if (timing === 'after-suspension') use(rejected)
    throw failure
  }
  let captured: unknown
  try {
    const result = await render(Broken)
    await normalizeSsrResponse(result).response.text()
  } catch (error) { captured = error }
  expect(captured).toBe(failure)
  expect(failure.stack).toContain(`broken tool ${timing}`)
})

it('成功的异步 SSR 保留正文、head、路由注水、状态和响应头', async () => {
  const ready = Promise.resolve('Complete tool')
  const result = normalizeSsrResponse(await render(() => createElement('h1', null, use(ready))))
  expect(result.response.status).toBe(200)
  expect(result.response.headers.get('X-Fixture')).toBe('kept')
  expect(result.response.headers.get('Content-Type')).toBe('text/html')
  const html = await result.response.text()
  expect(html).toContain('<h1>Complete tool</h1>')
  expect(html).toContain('<title>Static SSR fixture</title>')
  expect(html).toContain('hydration-sentinel')
  expect(html).toContain('nonce="fixture-nonce"')
})

it('正常 404 保留路由选择的状态，不把非 200 页面伪装成成功', async () => {
  const result = normalizeSsrResponse(await render(() => createElement('h1', null, 'Unused'), '/missing'))
  expect(result.response.status).toBe(404)
  expect(await result.response.text()).toContain('Missing page')
})
