import { deployTarget, publicOrigin, type DeployTarget, type PublicUrlConfiguration } from './urls'

/** 所有网站共用的公开地址，不暗示存在后端。 */
export interface WebsiteConfiguration { siteUrl: string }

/** 完整应用才声明API来源与部署目标。 */
export interface PublicBuildConfiguration extends WebsiteConfiguration, PublicUrlConfiguration {
  target: DeployTarget
  relativeApi: boolean
}

export type PublicApplicationConfiguration = Readonly<WebsiteConfiguration | PublicBuildConfiguration>

/** 只投影明确公开的四字段；构建环境中的私有值不能进入浏览器配置。 */
export function resolvePublicBuildConfiguration(input: {
  DEPLOY_TARGET?: string; SITE_URL: string; API_URL?: string
}): Readonly<PublicBuildConfiguration> {
  const target = deployTarget(input.DEPLOY_TARGET)
  const siteUrl = publicOrigin(input.SITE_URL)
  const apiUrl = input.API_URL === undefined ? siteUrl : publicOrigin(input.API_URL)
  if (target === 'vps' && (input.API_URL === undefined || apiUrl === siteUrl)) throw new Error('VPS requires a separate public API origin')
  return Object.freeze({ target, siteUrl, apiUrl, relativeApi: target === 'workers' && input.API_URL === undefined })
}

/** 纯静态模式只接收显式公开地址，不读取环境文件或验证后端目标与密钥。 */
export function resolveStaticSiteConfiguration(SITE_URL: string): Readonly<WebsiteConfiguration> {
  const siteUrl = publicOrigin(SITE_URL)
  return Object.freeze({ siteUrl })
}
