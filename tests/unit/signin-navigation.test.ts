import { afterEach, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beginSignIn, SignInLink, signInHref } from '../../src/lib/sign-in'

afterEach(() => vi.unstubAllGlobals())

it('Google 登录表单使用固定 API 并把归因留在请求正文', () => {
  const submit = vi.fn()
  const appendChild = vi.fn()
  const input = { type: '', name: '', value: '' }
  const form = { method: '', action: '', hidden: false, appendChild, submit }
  const append = vi.fn()
  vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'vps', siteUrl: 'https://site.example', apiUrl: 'https://api.example', relativeApi: false })
  vi.stubGlobal('document', { cookie: 'vt_attr=eyJmaXJzdCI6e319', createElement: (tag: string) => tag === 'form' ? form : input, body: { appendChild: append } })
  vi.stubGlobal('localStorage', { getItem: () => null })
  beginSignIn({ googleClientId: 'configured' }, '/zh/dashboard', '/zh/sign-in')
  expect(form).toMatchObject({ method: 'post', hidden: true, action: 'https://api.example/api/auth/google/start?redirect=%2Fzh%2Fdashboard' })
  expect(input).toEqual({ type: 'hidden', name: 'attribution', value: 'eyJmaXJzdCI6e319' })
  expect(appendChild).toHaveBeenCalledWith(input)
  expect(append).toHaveBeenCalledWith(form)
  expect(submit).toHaveBeenCalledOnce()
})

it('没有 Google 配置时导航到原有本地登录页', () => {
  const assign = vi.fn()
  vi.stubGlobal('location', { assign })
  beginSignIn(null, '/dashboard', '/sign-in')
  expect(assign).toHaveBeenCalledWith('/sign-in?redirect=%2Fdashboard')
  expect(signInHref(null, '/dashboard', '/sign-in')).toBe('/sign-in?redirect=%2Fdashboard')
})

it('服务端链接保留可复制的 GET 地址、样式和文案', () => {
  vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'vps', siteUrl: 'https://site.example', apiUrl: 'https://api.example', relativeApi: false })
  const html = renderToStaticMarkup(createElement(SignInLink, { config: { googleClientId: 'configured' }, redirect: '/dashboard', signInPath: '/sign-in', className: 'btn-primary', children: '登录' }))
  expect(html).toContain('href="https://api.example/api/auth/google/start?redirect=%2Fdashboard"')
  expect(html).toContain('class="btn-primary"')
  expect(html).toContain('登录</a>')
})
