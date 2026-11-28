import { Hono } from 'hono'
import { expect, it } from 'vitest'
import { site, LOCALES, localePath } from '../../src/config/site'
import { createSeoRoutes, PUBLIC_PATHS } from '../../src/server/seo'

import type { AppContext } from '../../src/server/types'

/** 明确原生配置请求无Env；保留网站canonical，不因API Host变化。 */
function native(indexable: boolean) {
  const host = new Hono<AppContext>()
  host.use('*', async (c, next) => {
    Object.defineProperty(c, 'env', { get() { throw new Error('Native SEO must not read Env') } })
    await next()
  })
  host.route('/', createSeoRoutes<AppContext>({ indexable }))
  return host
}
it('原生robots明确生产允许，预览禁止，保留缓存与内容类型', async () => {
  for (const indexable of [true, false]) {
    const response = await native(indexable).request('https://api.example/robots.txt')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/plain')
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600')
    const body = await response.text()
    if (indexable) {
      expect(body).toContain('Allow: /\nDisallow: /api/')
      expect(body).toContain(`Sitemap: https://${site.domain}/sitemap.xml`)
    } else expect(body).toBe('User-agent: *\nDisallow: /\n')
  }
})
it('原生sitemap与llms仍包含完整公开站点路径，不使用API来源', async () => {
  const host = native(true)
  const response = await host.request('https://api.example/sitemap.xml')
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toContain('application/xml')
  const xml = await response.text()
  for (const path of PUBLIC_PATHS) expect(xml).toContain(`https://${site.domain}${path === '/' ? '' : path}`)
  expect(xml).not.toContain('api.example')
  expect(xml).not.toContain('/sign-in')
  expect(xml).toContain(`https://${site.domain}/pricing</loc>`)
  for (const article of site.articles) {
    for (const locale of LOCALES) expect(xml).toContain(`<loc>https://${site.domain}${localePath(locale, `/${article.slug}`)}</loc><lastmod>${article.updatedAt}</lastmod>`)
  }
  const llms = await host.request('https://api.example/llms.txt')
  expect(llms.status).toBe(200)
  expect(await llms.text()).toContain(`# ${site.brandName}`)
})
