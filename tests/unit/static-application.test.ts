import { expect, it, vi } from 'vitest'
import { createStaticApplication } from '../../src/runtime/static-application'
import type { StaticHeaderPage } from '../../src/runtime/static-header-manifest'
import { privateShellPages } from '../../src/shared/private-shells'

it('共用路由仅读取已声明页面、私壳及有限资源，HEAD保留安全头', async () => {
  const shell = privateShellPages()[0]!
  const pages = new Map<string, StaticHeaderPage>([
    ['/', { path: '/', file: 'index.html', headers: { 'Content-Security-Policy-Report-Only': "script-src 'sha256-test'" } }],
    [shell.prerender.outputPath, { path: shell.prerender.outputPath, file: shell.prerender.outputPath.slice(1), headers: { 'X-Robots-Tag': 'noindex, nofollow' } }],
  ])
  const read = vi.fn(async () => new TextEncoder().encode('actual bytes'))
  const app = createStaticApplication(pages, read)
  const response = await app(new Request('https://site.example/', { method: 'HEAD' }))
  expect(response?.status).toBe(200)
  expect(response?.headers.get('content-length')).toBe('12')
  expect(response?.headers.get('content-security-policy-report-only')).toContain('sha256-test')
  expect(await response?.text()).toBe('')
  for (const path of ['/unknown', '/assets/key.env', '/%2e%2e/secret', '/demo/file.sql']) {
    expect((await app(new Request(`https://site.example${path}`)))?.status).toBe(404)
  }
  expect(read).toHaveBeenCalledTimes(1)
  expect(await app(new Request('https://site.example/api/me'))).toBeNull()
  expect((await app(new Request('https://site.example/assets/app.js')))?.headers.get('content-type')).toContain('javascript')
})
it('文件缺失返回404，未知读取失败保持原始错误和堆栈', async () => {
  const missing = createStaticApplication(new Map(), async () => null)
  expect((await missing(new Request('https://site.example/assets/app.js')))?.status).toBe(404)
  const error = new Error('storage unavailable')
  const failed = createStaticApplication(new Map(), async () => { throw error })
  await expect(failed(new Request('https://site.example/assets/app.js'))).rejects.toBe(error)
})

it('开发结账须显式启用，只给双语已注册mock路径送私壳，GET/HEAD保持私有缓存及索引头', async () => {
  const pages = new Map<string, StaticHeaderPage>(privateShellPages().map(shell => [shell.prerender.outputPath, {
    path: shell.prerender.outputPath, file: shell.prerender.outputPath.slice(1), headers: { 'X-Robots-Tag': 'noindex, nofollow' },
  }]))
  const read = async (file: string) => new TextEncoder().encode(file)
  const standard = createStaticApplication(pages, read)
  const disabled = createStaticApplication(pages, read, { developmentCheckout: false })
  const development = createStaticApplication(pages, read, { developmentCheckout: true })
  for (const [path, locale] of [['/checkout/mock', 'en'], ['/zh/checkout/mock', 'zh']]) {
    const url = `https://site.example${path}?order=real-order`
    expect((await standard(new Request(url)))?.status).toBe(404)
    expect((await disabled(new Request(url)))?.status).toBe(404)
    for (const method of ['GET', 'HEAD']) {
      const response = await development(new Request(url, { method }))
      expect(response?.status).toBe(200)
      expect(response?.headers.get('cache-control')).toBe('private, no-store')
      expect(response?.headers.get('x-robots-tag')).toBe('noindex, nofollow')
      expect(response?.headers.get('location')).toBeNull()
      expect(await response?.text()).toBe(method === 'HEAD' ? '' : `_shells/private-${locale}.html`)
    }
    expect((await development(new Request(url, { method: 'POST' })))?.status).toBe(405)
  }
  for (const path of ['/en/checkout/mock', '/fr/checkout/mock', '/checkout/mock/extra', '/zh/checkout/mocks', '/checkout/%6dock']) {
    expect((await development(new Request(`https://site.example${path}`)))?.status).toBe(404)
  }
})
