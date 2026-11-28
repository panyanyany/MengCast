import { publicOrigin } from '../../shared/urls'
import { handleUmamiProxy, type UmamiConfiguration, type UmamiDependencies } from '../umami'

/** /s只开放固定网站的无Cookie统计上报；共享代理保原body/状态/可信IP协议。 */
export function createNativeUmami(configuration: UmamiConfiguration, siteOrigin: string, dependencies: UmamiDependencies) {
  const site = publicOrigin(siteOrigin)
  return async (request: Request): Promise<Response | null> => {
    const path = new URL(request.url).pathname
    if (path !== '/s/script.js' && path !== '/s/api/send') return null
    if (path === '/s/script.js') return await handleUmamiProxy(request, configuration, dependencies) ?? null
    const headers = new Headers({ Vary: 'Origin', 'Cache-Control': 'no-store' })
    if (request.headers.get('origin') !== site) return new Response(null, { status: 403, headers })
    headers.set('Access-Control-Allow-Origin', site)
    // 无会话Cookie依赖，不开启Access-Control-Allow-Credentials。
    if (request.method === 'OPTIONS') {
      headers.set('Vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers')
      const method = request.headers.get('access-control-request-method')
      const requested = (request.headers.get('access-control-request-headers') ?? '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean)
      if (method !== 'POST' || requested.some(value => !['content-type', 'x-umami-cache'].includes(value))) return new Response(null, { status: 403, headers })
      headers.set('Access-Control-Allow-Methods', 'POST')
      headers.set('Access-Control-Allow-Headers', 'Content-Type, X-Umami-Cache')
      return new Response(null, { status: 204, headers })
    }
    const response = await handleUmamiProxy(request, configuration, dependencies)
    if (!response) throw new Error('Missing registered statistics response')
    const result = new Headers(response.headers)
    result.set('Vary', 'Origin'); result.set('Access-Control-Allow-Origin', site)
    result.delete('Access-Control-Allow-Credentials')
    return new Response(response.body, { status: response.status, headers: result })
  }
}
