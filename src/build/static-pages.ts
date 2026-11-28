import { privateShellPages } from '../shared/private-shells'
import { publicPagePaths, type ApplicationMode } from '../config/pages'

/** 公开正文路径由真实语言和文章配置枚举，不爬链接发现私有/动态页面。 */
export function staticPublicPaths(mode: ApplicationMode = 'full'): readonly string[] {
  return publicPagePaths(mode)
}

/** 仅供构建渲染入口；未知路径不得以分享missing或私人loading的200页面冒成功。 */
export function isStaticPublicPath(pathname: string, mode: ApplicationMode = 'full'): boolean {
  const normalized = pathname === '/' ? pathname : pathname.replace(/\/$/, '')
  return staticPublicPaths(mode).includes(normalized)
}

/** 非CF入口与显式公开预渲染一起选择；保持默认Workers原插件及入口发现规则。 */
export function staticPublicStartOptions(mode: ApplicationMode = 'full') {
  return {
    server: { entry: 'build/static-server' },
    pages: [...staticPublicPaths(mode).map(path => ({ path })), ...(mode === 'full' ? privateShellPages() : [])],
    prerender: { enabled: true, autoStaticPathsDiscovery: false, crawlLinks: false, failOnError: true, autoSubfolderIndex: true },
    // 成熟多语言SEO协议后继单独接线，不能生成另一份不一致的默认sitemap。
    sitemap: { enabled: false },
  }
}
