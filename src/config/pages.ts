import { LOCALES, localePath, site } from './site'

export type ApplicationMode = 'static' | 'full'
export type PublicPage = { path: string; requiresBackend: boolean; sitemap: boolean; lastmod: string }

// 这里只记录页面可用性与收录规则；匹配动态路由、语言和权限仍由 TanStack 负责。
const PUBLIC_PAGES = [
  { path: '/', requiresBackend: false, sitemap: true },
  { path: '/pricing', requiresBackend: true, sitemap: true },
  { path: '/guides', requiresBackend: false, sitemap: true },
  { path: '/contact', requiresBackend: true, sitemap: true },
  { path: '/report', requiresBackend: true, sitemap: true },
  { path: '/refund-policy', requiresBackend: true, sitemap: true },
  { path: '/terms-of-service', requiresBackend: false, sitemap: true },
  { path: '/privacy-policy', requiresBackend: false, sitemap: true },
  { path: '/phone-upload', requiresBackend: true, sitemap: false },
  { path: '/verify', requiresBackend: true, sitemap: true },
  { path: '/sign-in', requiresBackend: true, sitemap: false },
] as const

/** 文章使用真实配置展开；指南的修改日期随最新文章更新，保持原 sitemap 语义。 */
export function pagesForMode(mode: ApplicationMode = 'full'): PublicPage[] {
  const pages: PublicPage[] = PUBLIC_PAGES.map(page => ({
    ...page,
    lastmod: page.path === '/guides'
      ? [site.seo.updatedAt, ...site.articles.map(article => article.updatedAt)].sort().at(-1)!
      : site.seo.updatedAt,
  }))
  pages.push(...site.articles.map(article => ({
    path: `/${article.slug}`, requiresBackend: false, sitemap: true, lastmod: article.updatedAt,
  })))
  return pages.filter(page => (page.path !== '/verify' || site.aiMetadata.enabled) && (mode === 'full' || !page.requiresBackend))
}

/** 构建、访问限制和导航共用双语公开正文范围，不维护另一份路径名单。 */
export function publicPagePaths(mode: ApplicationMode = 'full'): readonly string[] {
  return Object.freeze([...new Set(LOCALES.flatMap(locale => pagesForMode(mode).map(page => localePath(locale, page.path))))])
}

/** 仅执行模式限制；完整模式保留现有动态路由，未知路径仍由路由器返回 404。 */
export function isPageAvailable(pathname: string, mode: ApplicationMode = 'full'): boolean {
  if (/^\/(?:zh\/)?verify\/?$/.test(pathname) && !site.aiMetadata.enabled) return false
  if (mode === 'full') return true
  const normalized = pathname === '/' ? pathname : pathname.replace(/\/$/, '')
  return publicPagePaths(mode).includes(normalized)
}
