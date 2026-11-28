import { isPrivateShellRenderRequest, privateShellFor, privateShellPages } from '../../src/shared/private-shells'
import { expect, it } from 'vitest'
import { isPageAvailable } from '../../src/config/pages'
import { site, LOCALES, localePath } from '../../src/config/site'
import { isStaticPublicPath, staticPublicPaths, staticPublicStartOptions } from '../../src/build/static-pages'

it('明确包含双语公开正文和当前真实文章，不依赖爬取或私有请求', () => {
  const paths = staticPublicPaths()
  for (const locale of LOCALES) {
    for (const page of ['/', '/pricing', '/guides', '/contact', '/report', '/refund-policy', '/terms-of-service', '/privacy-policy', '/sign-in']) {
      expect(paths).toContain(localePath(locale, page))
    }
    for (const article of site.articles) expect(paths).toContain(localePath(locale, `/${article.slug}`))
  }
  expect(paths).toHaveLength(LOCALES.length * (10 + site.articles.length + (site.aiMetadata.enabled ? 1 : 0)))
  expect(new Set(paths).size).toBe(paths.length)
  expect(isStaticPublicPath('/pricing/')).toBe(true)
  expect(isStaticPublicPath('/zh/pricing/')).toBe(true)
})

it.each(['/admin', '/admin/users', '/dashboard', '/dashboard/orders/private', '/checkout/success', '/checkout/mock',
  '/v/private', '/zh/v/private', '/api/me', '/media/outputs/private', '/en/pricing', '/fr/pricing', '/missing', '//pricing'])('构建入口拒绝非公开正文：%s', path => {
  expect(staticPublicPaths()).not.toContain(path)
  expect(isStaticPublicPath(path)).toBe(false)
})

it('非CF构建固定独立server入口和完整显式pages，关闭自动发现/爬取及默认sitemap', () => {
  const options = staticPublicStartOptions()
  expect(options.server).toEqual({ entry: 'build/static-server' })
  expect(options.pages.filter(page => isStaticPublicPath(page.path)).map(page => page.path)).toEqual(staticPublicPaths())
  expect(options.pages).toHaveLength(staticPublicPaths().length + privateShellPages().length)
  expect(options.prerender).toMatchObject({ enabled: true, failOnError: true, autoStaticPathsDiscovery: false, crawlLinks: false })
  expect(options).not.toHaveProperty('spa')
  expect(options.sitemap.enabled).toBe(false)
})


it('正式Start prerender分别生成双语用户壳和后台壳，不覆盖公开正文', () => {
  expect(privateShellPages()).toEqual([
    { path: '/dashboard', prerender: { outputPath: '/_shells/private-en.html', autoSubfolderIndex: false, crawlLinks: false, headers: { 'X-TSS_SHELL': 'true' } }, sitemap: { exclude: true } },
    { path: '/zh/dashboard', prerender: { outputPath: '/_shells/private-zh.html', autoSubfolderIndex: false, crawlLinks: false, headers: { 'X-TSS_SHELL': 'true' } }, sitemap: { exclude: true } },
    { path: '/admin', prerender: { outputPath: '/_shells/admin.html', autoSubfolderIndex: false, crawlLinks: false, headers: { 'X-TSS_SHELL': 'true' } }, sitemap: { exclude: true } },
  ])
  expect(isPrivateShellRenderRequest(new Request('https://site.example/dashboard'))).toBe(false)
  expect(isPrivateShellRenderRequest(new Request('https://site.example/admin', { headers: { 'X-TSS_SHELL': 'true' } }))).toBe(true)
  expect(isPrivateShellRenderRequest(new Request('https://site.example/zh/dashboard/', { headers: { 'X-TSS_SHELL': 'true' } }))).toBe(true)
  expect(isPrivateShellRenderRequest(new Request('https://site.example/v/private', { headers: { 'X-TSS_SHELL': 'true' } }))).toBe(false)
})

it.each(['/dashboard', '/dashboard/billing', '/dashboard/settings', '/dashboard/orders/order-1',
  '/admin', '/admin/users', '/admin/users/user-1', '/admin/orders/order-1', '/admin/emails', '/checkout/success'])('只给已注册英文私人路径映射明确壳：%s', path => {
  expect(privateShellFor(path)).toBe(path.startsWith('/admin') ? '/_shells/admin.html' : '/_shells/private-en.html')
})

it.each(['/zh/dashboard', '/zh/dashboard/orders/order-1', '/zh/checkout/success'])('中文私人路径保中文壳：%s', path => {
  expect(privateShellFor(path)).toBe('/_shells/private-zh.html')
})

it.each(['/', '/pricing', '/v/private', '/zh/v/private', '/api/me', '/media/private', '/missing', '/adminfoo', '/admin/unknown',
  '/admin/users/a/b', '/dashboardfoo', '/dashboard/orders/', '/checkout/mock', '/en/dashboard', '/fr/dashboard', '/zh/admin',
  '/dashboard/orders/a%2fb', '/dashboard/orders/..', '/dashboard?x=1', '//dashboard'])('未知/公开/开发路径绝不回壳：%s', path => {
  expect(privateShellFor(path)).toBeNull()
})

it('纯静态只开放无需后端的双语正文，不生成私人壳', () => {
  const paths = staticPublicPaths('static')
  for (const locale of LOCALES) {
    for (const page of ['/', '/guides', '/privacy-policy', '/terms-of-service']) expect(paths).toContain(localePath(locale, page))
    for (const article of site.articles) expect(paths).toContain(localePath(locale, `/${article.slug}`))
    for (const page of ['/pricing', '/contact', '/report', '/refund-policy', '/sign-in', '/dashboard', '/admin']) {
      expect(isStaticPublicPath(localePath(locale, page), 'static')).toBe(false)
    }
  }
  expect(paths).toHaveLength(LOCALES.length * (4 + site.articles.length))
  expect(staticPublicStartOptions('static').pages.map(page => page.path)).toEqual(paths)
  expect(isStaticPublicPath('/zh/guides/', 'static')).toBe(true)
})


it('模式限制不接管完整路由，静态拒绝未知语言、动态路径和非pathname输入', () => {
  for (const path of ['/admin', '/dashboard/orders/order-1', '/v/private', '/api/me', '/en/guides', '/fr/guides', '//guides', '/guides?x=1', '/guides#intro']) {
    expect(isPageAvailable(path, 'static')).toBe(false)
    expect(isPageAvailable(path, 'full')).toBe(true)
  }
  expect(isPageAvailable('/zh/guides/', 'static')).toBe(true)
})
