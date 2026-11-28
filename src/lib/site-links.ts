import { isPageAvailable } from '#/config/pages'
import { localePath, type Locale } from '#/config/site'
import type { Content } from '#/content/en'
import { siteUi } from '#/content/site-ui'
import { applicationMode, hasBackend } from './application-mode'
import { stripLocale } from './i18n'

/** 站内地址按当前语言和页面范围解析；外部 URL、邮件等地址保持原样。 */
export function siteLinkHref(href: string, locale: Locale): string | undefined {
  if (!href.startsWith('/') && !href.startsWith('#')) return href
  if (href.startsWith('//')) return href
  const local = href.startsWith('#') ? `/${href}` : href
  const pathname = local.split(/[?#]/, 1)[0]!
  const path = localePath(locale, stripLocale(pathname))
  if (!isPageAvailable(path, applicationMode())) return undefined
  return path + local.slice(pathname.length)
}

/** 导航和页脚共用过滤，查询参数和锚点不参与页面可用性匹配。 */
export function availableSiteLinks(links: Array<{ href: string; label: string }>, locale: Locale) {
  return links.flatMap(link => {
    const href = siteLinkHref(link.href, locale)
    return href === undefined ? [] : [{ ...link, href }]
  })
}

/** 自定义工具不猜测视频锚点；默认静态首页没有创建入口，完整视频站保留风格预选。 */
export function homeActionHref(content: Pick<Content, 'homeAction'>, locale: Locale, styleId?: string): string | undefined {
  if (content.homeAction !== undefined) return siteLinkHref(content.homeAction, locale)
  // 错误示范：无条件拼接 #create 会让图片、文档工具的行动按钮跳到不存在的区块。
  if (siteUi.Home) return localePath(locale, '/')
  if (!hasBackend()) return undefined
  return `${localePath(locale, '/')}${styleId ? `?style=${encodeURIComponent(styleId)}` : ''}#create`
}
