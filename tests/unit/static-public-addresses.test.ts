import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules() })

it('静态SEO head、结构化数据和根图片都使用构建网站origin', async () => {
  vi.stubGlobal('__APPLICATION_MODE__', 'static')
  vi.stubGlobal('__PUBLIC_CONFIGURATION__', { siteUrl: 'https://preview.example' })
  const { loadContent, getContent, pageHead } = await import('../../src/lib/i18n')
  await loadContent('zh')
  const head = pageHead('zh', '/guides', '指南', '说明')
  expect(head.links).toContainEqual({ rel: 'canonical', href: 'https://preview.example/zh/guides' })
  expect(head.meta).toContainEqual({ property: 'og:url', content: 'https://preview.example/zh/guides' })
  const { homeJsonLd } = await import('../../src/lib/seo')
  const json = JSON.stringify(homeJsonLd('zh', '说明', { name: '示例', description: '示例' }))
  expect(json).toContain('https://preview.example/#organization')
  expect(json).toContain('https://preview.example/demo/')
  expect(json).not.toContain('https://example.com')
  const { Route } = await import('../../src/routes/__root')
  const rootHead = Route.options.head! as () => { meta: Array<Record<string, string>> }
  const images = rootHead().meta.filter(item => item.property === 'og:image' || item.name === 'twitter:image')
  expect(images).toHaveLength(2)
  for (const image of images) expect(image.content).toMatch(/^https:\/\/preview\.example\//)
  expect(getContent('zh')).toBeDefined()
})

it('完整模式保持正式域名；静态缺公开配置明确报错', async () => {
  const { absoluteUrl } = await import('../../src/lib/i18n')
  const { site } = await import('../../src/config/site')
  vi.stubGlobal('__APPLICATION_MODE__', 'full')
  expect(absoluteUrl('/guides')).toBe(`https://${site.domain}/guides`)
  vi.stubGlobal('__APPLICATION_MODE__', 'static')
  expect(() => absoluteUrl('/guides')).toThrow('Missing public build configuration')
})
