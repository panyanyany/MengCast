/** 只接公开origin；私有宿主配置不得通过此合同进入浏览器。 */
export interface PublicUrlConfiguration { siteUrl: string; apiUrl: string }
export type DeployTarget = 'workers' | 'vps'

/** 部署目标只在构建/启动确定，未知值立即失败。 */
export function deployTarget(value: string | undefined): DeployTarget {
  if (value === undefined || value === 'workers') return 'workers'
  if (value === 'vps') return value
  throw new Error('Invalid DEPLOY_TARGET')
}

/** 配置必须是无凭据、无路径及query的HTTP origin，错误不回显配置值。 */
export function publicOrigin(value: string): string {
  let url: URL
  try { url = new URL(value) } catch { throw new Error('Invalid public origin') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Invalid public origin')
  return url.origin
}

/** 路径只能在所选origin内，拒绝协议相对、反斜杠和控制字符。 */
function path(value: string): string {
  if (!value.startsWith('/') || value.startsWith('//') || [...value].some(char => char === '\\' || char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127)) throw new Error('Invalid public path')
  // 编码后的点段或分隔符也不能绕过固定路由角色。
  if (/%(?:2e|2f|5c)/i.test(value.split(/[?#]/)[0]!)) throw new Error('Invalid public path')
  const pathname = value.split(/[?#]/)[0]!
  if (pathname.split('/').some(part => part === '.' || part === '..')) throw new Error('Invalid public path')
  return value
}

/** 网站链接只需要网站来源，纯静态站无需构造API配置。 */
export function publicWebsiteUrl(configuration: { siteUrl: string }, value: string): string {
  return new URL(path(value), publicOrigin(configuration.siteUrl)).href
}

/** 网站、API和媒体仅由已校验的固定配置生成，不接Request或Host。 */
export function createPublicUrls(configuration: PublicUrlConfiguration) {
  const site = publicOrigin(configuration.siteUrl), api = publicOrigin(configuration.apiUrl)
  const website = (value: string) => new URL(path(value), site).href
  const backend = (value: string) => {
    if (!path(value).startsWith('/api/')) throw new Error('Invalid API path')
    return new URL(value, api).href
  }
  const media = (value: string) => {
    if (!path(value).startsWith('/media/')) throw new Error('Invalid media path')
    return new URL(value, api).href
  }
  return Object.freeze({ website, api: backend, media,
    oauthCallback: () => backend('/api/auth/google/callback'),
    // 回调只准已装配的生成服务商，token由调用方传给URLSearchParams编码。
    generationCallback(provider: 'fal' | 'yir' | 'nanoapi', generationId: string, token: string) {
      if (!['fal', 'yir', 'nanoapi'].includes(provider)) throw new Error('Invalid callback provider')
      const url = new URL(backend(`/api/webhooks/${provider}`))
      url.searchParams.set('gen', generationId)
      url.searchParams.set('token', token)
      return url.href
    },
  })
}
