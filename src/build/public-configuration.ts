// 保留构建解析入口；公开地址解析是运行时也可复用的纯规则。
export { resolvePublicBuildConfiguration, resolveStaticSiteConfiguration } from '../shared/public-configuration'
export type { PublicBuildConfiguration } from '../shared/public-configuration'
