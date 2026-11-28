import { DEFAULT_LOCALE, LOCALES, localePath } from '../config/site'
import type { PublicPage } from '../config/pages'

/** 两种部署共用收录XML；地址生成由调用方提供，保留各自canonical的根路径语义。 */
export function renderSitemap(pages: readonly Pick<PublicPage, 'path' | 'lastmod'>[], absoluteUrl: (path: string) => string): string {
  const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
  const urls = pages.flatMap(page => LOCALES.map(locale => {
    const alternates = [...LOCALES.map(alt => `<xhtml:link rel="alternate" hreflang="${alt}" href="${escape(absoluteUrl(localePath(alt, page.path)))}"/>`),
      `<xhtml:link rel="alternate" hreflang="x-default" href="${escape(absoluteUrl(localePath(DEFAULT_LOCALE, page.path)))}"/>`].join('')
    return `<url><loc>${escape(absoluteUrl(localePath(locale, page.path)))}</loc><lastmod>${escape(page.lastmod)}</lastmod>${alternates}</url>`
  }))
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${urls.join('\n')}\n</urlset>\n`
}
