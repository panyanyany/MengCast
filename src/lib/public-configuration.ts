import type { PublicBuildConfiguration, PublicApplicationConfiguration } from '../shared/public-configuration'
import { createPublicUrls, publicOrigin, publicWebsiteUrl } from '../shared/urls'

declare const __PUBLIC_CONFIGURATION__: PublicApplicationConfiguration

/** 唯一来源是Vite公开白名单；缺少构建注入必须报错，不能猜Host或回退错误API。 */
export function publicApiRequest(path: string): { url: string; credentials: RequestCredentials } {
  const configuration = backendConfiguration()
  // 即使走相对路径，也先核固定API角色，防止把浏览器凭据带给外部输入地址。
  const absolute = createPublicUrls(configuration).api(path)
  return { url: configuration.relativeApi ? path : absolute,
    credentials: configuration.relativeApi ? 'same-origin' : 'include' }
}

/** OAuth是浏览器导航，沿同一固定API地址策略，不接受Request/Host作为地址来源。 */
export function publicApiHref(path: string): string { return publicApiRequest(path).url }

/** 统计代理使用固定/s路由，不能冒充只允许/api前缀的业务API地址。 */
export function analyticsScriptAddress(configuration: Readonly<PublicBuildConfiguration>): string {
  const origin = publicOrigin(configuration.apiUrl)
  return configuration.relativeApi ? '/s/script.js' : new URL('/s/script.js', origin).href
}

/** 公开构建配置仍是唯一来源；不读取窗口Host、私有Umami实例或任意调用路径。 */
export function publicAnalyticsScriptHref(): string {
  return analyticsScriptAddress(backendConfiguration())
}

/** 媒体与业务API角色独立校验；默认Workers保相对路径，跨origin只用固定公开API。 */
export function publicMediaHref(path: string, absoluteUrl = false): string {
  const configuration = backendConfiguration(), absolute = createPublicUrls(configuration).media(path)
  return configuration.relativeApi && !absoluteUrl ? path : absolute
}

/** 分享及复制链接固定网站origin，不由当前窗口或API来源猜测。 */
export function publicWebsiteHref(path: string): string {
  if (typeof __PUBLIC_CONFIGURATION__ === 'undefined') throw new Error('Missing public build configuration')
  const configuration = __PUBLIC_CONFIGURATION__
  const absolute = publicWebsiteUrl(configuration, path)
  // 旧同源Workers保留相对导航；独立静态网站始终使用固定网站origin。
  return 'relativeApi' in configuration && configuration.relativeApi ? path : absolute
}

/** SEO和静态资源始终使用编译时网站origin，即使同源导航允许相对路径也不回退。 */
export function publicAbsoluteWebsiteHref(path: string): string {
  if (typeof __PUBLIC_CONFIGURATION__ === 'undefined') throw new Error('Missing public build configuration')
  return publicWebsiteUrl(__PUBLIC_CONFIGURATION__, path)
}

/** 后端地址只接受完整应用配置；误用时立即暴露调用栈。 */
function backendConfiguration(): Readonly<PublicBuildConfiguration> {
  if (typeof __PUBLIC_CONFIGURATION__ === 'undefined') throw new Error('Missing public build configuration')
  if (!('apiUrl' in __PUBLIC_CONFIGURATION__)) throw new Error('Backend unavailable in static site')
  return __PUBLIC_CONFIGURATION__
}
