import type { HttpAppContext } from './http-context'
import { resolveHttpDependencies, type HttpDependencies } from './http-dependencies'
import { Hono } from 'hono'
import { ARTICLES, DEFAULT_LOCALE, LOCALES, STYLES, formatPrice, localePath, sellingPlans, site } from '#/config/site'
import { absoluteUrl, loadContent } from '#/lib/i18n'
import { renderSitemap } from '../shared/sitemap'
import { pagesForMode } from '#/config/pages'

// IndexNow 验证文件：site.seo.indexNowKey 非空时在 /<key>.txt 返回 key 本身（pnpm seo:indexnow 用它提交 URL）
const INDEXNOW_PATH = site.seo.indexNowKey ? `/${site.seo.indexNowKey}.txt` : null

// server.ts 用它决定交给 Hono 还是 TanStack
export function isSeoPath(pathname: string) {
  return pathname === '/sitemap.xml' || pathname === '/robots.txt' || pathname === '/llms.txt' || pathname === INDEXNOW_PATH
}

// 完整应用和纯静态产物使用同一份收录规则，避免新增页面时两边分叉。
const indexedPages = pagesForMode('full').filter(page => page.sitemap)
export const PUBLIC_PATHS = indexedPages.map(page => page.path)

/** 原生入口提供明确抓取策略；默认Workers仍按每次请求的环境判断。 */
export function createSeoRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<{ indexable: boolean }, E>) {
  const seoRoutes = new Hono<E>()
  // URL 与页面 canonical 同源（site.domain），避免 sitemap 与 canonical 不一致
  seoRoutes.get('/sitemap.xml', (c) => {
    const xml = renderSitemap(indexedPages, absoluteUrl)
    return c.body(xml, 200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' })
  })

  if (INDEXNOW_PATH) {
    seoRoutes.get(INDEXNOW_PATH, (c) => c.text(site.seo.indexNowKey, 200, { 'Cache-Control': 'public, max-age=86400' }))
  }

  // 只有正式站（APP_ENV=production）允许抓取；staging 和本地整体禁止，避免与正式站重复收录
  seoRoutes.get('/robots.txt', (c) => {
    const body = resolveHttpDependencies(provided, c).indexable
      ? [
          'User-agent: *',
          'Allow: /',
          'Disallow: /api/',
          'Disallow: /admin',
          ...LOCALES.map((locale) => `Disallow: ${localePath(locale, '/checkout/')}`),
          '',
          `Sitemap: ${absoluteUrl('/sitemap.xml')}`,
        ].join('\n')
      : ['User-agent: *', 'Disallow: /'].join('\n')
    return c.text(`${body}\n`, 200, { 'Cache-Control': 'public, max-age=3600' })
  })

  // llms.txt（https://llmstxt.org/）：给 AI 搜索引用本站的摘要。内容全部由 site 配置和英文文案生成，
  // 事实句只写配置里确实有的字段，避免 AI 把时长、价格、方向说错
  seoRoutes.get('/llms.txt', async (c) => {
    const en = await loadContent('en')
    const link = (title: string, path: string, note?: string) => `- [${title}](${absoluteUrl(path)})${note ? `: ${note}` : ''}`
    const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
    const { upload, retention } = site

    const styleNames = STYLES.map((style) => en.styles[style.id as keyof typeof en.styles].name)
    const durations = site.durations.map((d) => `${d.seconds}-second clip: ${plural(d.credits, 'credit')}`)
    const packs = site.packages.map((p) => `${plural(p.credits, 'credit')} for ${formatPrice(p.priceCents, p.currency)}`)
    const formats = upload.contentTypes.map((type) => type.replace('image/', '').toUpperCase())
    const facts = [
      `Input: one photo (${formats.join(', ')}, up to ${Math.round(upload.maxBytes / 1024 / 1024)} MB).`,
      `Style${styleNames.length === 1 ? '' : 's'}: ${styleNames.join(', ')}.`,
      `Output: a vertical ${site.template.aspectRatio} video; available lengths and cost: ${durations.join('; ')}.`,
      `Credit packs (one-time purchase, credits from packs never expire): ${packs.join('; ')}.`,
      ...(sellingPlans.length > 0
        ? [`Subscriptions: ${sellingPlans.map((p) => `${formatPrice(p.priceCents, p.currency)} per ${p.interval} for ${plural(p.credits, 'credit')} each month`).join('; ')}.`]
        : []),
      'If a render fails, the credits are refunded automatically.',
      retention.outputDays > 0 ? `Finished videos are kept for ${retention.outputDays} days.` : 'Finished videos are kept until the user deletes them.',
      'An account is required; users sign in with Google.',
    ]

    const lines = [
      `# ${site.brandName}`,
      '',
      `> ${en.meta.homeDescription}`,
      '',
      '## Key facts',
      '',
      ...facts.map((fact) => `- ${fact}`),
      '',
      '## Pages',
      '',
      link(en.meta.homeTitle, '/', en.meta.homeDescription),
      link(en.meta.pricingTitle, '/pricing', en.meta.pricingDescription),
      link(en.guides.metaTitle, '/guides', en.guides.description),
      '',
      '## Guides',
      '',
      ...ARTICLES.map((article) => link(en.articles[article.key].title, `/${article.slug}`, en.articles[article.key].description)),
      '',
      '## Optional',
      '',
      ...LOCALES.filter((locale) => locale !== DEFAULT_LOCALE).map((locale) => link(`Home (${locale})`, localePath(locale, '/'))),
      link(en.legal.terms.title, '/terms-of-service'),
      link(en.legal.privacy.title, '/privacy-policy'),
      link(en.legal.refund.title, '/refund-policy'),
      `- Contact: ${site.supportEmail}`,
    ]
    return c.body(`${lines.join('\n')}\n`, 200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' })
  })

  return seoRoutes
}
