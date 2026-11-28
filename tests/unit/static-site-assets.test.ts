import { afterEach, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeStaticSiteAssets, renderAssetsHeaders } from '../../src/build/static-site-assets'
import { site, LOCALES, localePath } from '../../src/config/site'

let directory = ''
afterEach(async () => { if (directory) await rm(directory, { recursive: true, force: true }) })

it('静态辅助产物保留双语SEO而不承诺账号或支付能力', async () => {
  directory = await mkdtemp(join(tmpdir(), 'site-assets-'))
  await writeFile(join(directory, 'keep-video.mp4'), 'keep')
  await writeStaticSiteAssets(directory, 'https://static.example')
  const xml = await readFile(join(directory, 'sitemap.xml'), 'utf8')
  expect(xml).toContain('hreflang="x-default"')
  expect(xml).toContain('hreflang="zh"')
  expect(xml).toContain(`<lastmod>${site.seo.updatedAt}</lastmod>`)
  expect(xml).not.toContain('/pricing')
  expect(xml).not.toContain('/sign-in')
  for (const article of site.articles) {
    for (const locale of LOCALES) expect(xml).toContain(`<loc>https://static.example${localePath(locale, `/${article.slug}`)}</loc><lastmod>${article.updatedAt}</lastmod>`)
  }
  const latest = [site.seo.updatedAt, ...site.articles.map(article => article.updatedAt)].sort().at(-1)
  expect(xml).toContain(`<loc>https://static.example/guides</loc><lastmod>${latest}</lastmod>`)

  expect(xml).toContain('https://static.example/zh/guides')
  const error = await readFile(join(directory, '404.html'), 'utf8')
  expect(error).toContain('Page not found')
  expect(error).toContain('页面不存在')
  expect(error).not.toContain('<script')
  expect(JSON.parse(await readFile(join(directory, 'health.json'), 'utf8'))).toEqual({ ok: true, mode: 'static' })
  expect(await readFile(join(directory, 'robots.txt'), 'utf8')).toContain('Sitemap: https://static.example/sitemap.xml')
  expect(await readFile(join(directory, 'llms.txt'), 'utf8')).not.toContain('/pricing')
  expect(await readFile(join(directory, 'keep-video.mp4'), 'utf8')).toBe('keep')
})

it('Assets头保留缓存规则，按页而非全站hash，覆盖规范路径及物理路径', () => {
  const entries = [{ path: '/guides', file: 'guides/index.html', headers: { 'Content-Security-Policy-Report-Only': "script-src 'sha256-one'" } }]
  const headers = renderAssetsHeaders('/*\n  X-Content-Type-Options: nosniff\n/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n', entries)
  expect(headers).toContain('/guides\n')
  expect(headers).toContain('/guides/\n')
  expect(headers).toContain('/guides/index.html\n')
  expect(headers).toContain('immutable')
  expect(() => renderAssetsHeaders('', [{ ...entries[0]!, headers: { CSP: 'x'.repeat(2001) } }])).toThrow('/guides')
  expect(() => renderAssetsHeaders('', Array.from({ length: 101 }, (_, i) => ({ ...entries[0]!, path: `/p${i}` })))).toThrow('100')
})

it('真实共用_headers与逐页manifest合成时不重复安全头，保留页面CSP及404禁止收录', async () => {
  const { staticSiteSecurityHeaders } = await import('../../src/build/static-csp')
  const base = await readFile(new URL('../../public/_headers', import.meta.url), 'utf8')
  const policy = staticSiteSecurityHeaders(['page()'], 'https://site.example')
  const result = renderAssetsHeaders(base, [
    { path: '/', file: 'index.html', headers: policy },
    { path: '/404.html', file: '404.html', headers: { ...policy, 'X-Robots-Tag': 'noindex, nofollow' } },
  ])
  expect(result.match(/X-Content-Type-Options:/g)).toHaveLength(1)
  expect(result.match(/Permissions-Policy:/g)).toHaveLength(1)
  for (const section of result.split(/\n(?=\/)/).filter(section => /^(\/|\/index.html|\/404.html)\n/.test(section))) {
    expect(section).toContain('Content-Security-Policy-Report-Only:')
    expect(section).not.toContain('Permissions-Policy:')
    expect(section).not.toContain('X-Content-Type-Options:')
  }
  expect(result).toContain('X-Robots-Tag: noindex, nofollow')
  expect(result).toContain('Cache-Control: public, max-age=31536000, immutable')
})
