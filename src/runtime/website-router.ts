import { forwardPublicRequest } from './public-forward'
import { PERMISSIONS_POLICY } from '../shared/security-policy'
import { publicOrigin } from '../shared/urls'
import { createShareRenderer, type ShareRendererDependencies } from '../server/share-renderer'
import { SHARE_PAGE } from '../server/shares'
import { site } from '../config/site'

export type ShareMode = { kind: 'render'; dependencies: ShareRendererDependencies }
  | { kind: 'forward'; apiOrigin: string; transport?: typeof fetch }

/** 固定网站入口不接API泛代理；分享可选本地真实SSR或明确固定API的有限转发。 */
export function createWebsiteRouter(input: {
  staticPage: (request: Request) => Promise<Response | null>
  assets: (request: Request) => Promise<Response | null>
  production: boolean; share: ShareMode
}) {
  const { staticPage, assets } = input
  const share = input.share
  const api = share.kind === 'forward' ? publicOrigin(share.apiOrigin) : null
  const render = share.kind === 'render' ? createShareRenderer(share.dependencies) : null
  const seoPaths = new Set(['/robots.txt', '/sitemap.xml', '/llms.txt', ...(site.seo.indexNowKey ? [`/${site.seo.indexNowKey}.txt`] : [])])
  const route = async (request: Request): Promise<Response> => {
    const url = new URL(request.url), path = url.pathname
    // 拒绝协议相对和编码分隔符，避免301 Location变成外站导航。
    if (path.startsWith('//') || /\\|%(?:2f|5c)/i.test(path)) return new Response(null, { status: 404 })
    // 邀请Cookie由API自己签发；网站只给固定目标，不代理身份或用户query。
    if (api && (path === '/i' || path.startsWith('/i/'))) {
      const headers = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' }
      if (!/^\/i\/[A-Za-z0-9_-]{1,64}$/.test(path)) return new Response(null, { status: 404, headers })
      if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { ...headers, Allow: 'GET, HEAD' } })
      return new Response(null, { status: 302, headers: { ...headers, Location: new URL(path, api).href } })
    }
    // 沿成熟页面301协议；Location只返回同站路径，不信任Host/XFF生成目标。
    if (['GET', 'HEAD'].includes(request.method) && path.length > 1 && path.endsWith('/')
      && !/^\/(?:api|media|i|s|backend-assets)\//.test(path)) {
      return new Response(null, { status: 301, headers: { Location: `${path.replace(/\/+$/, '')}${url.search}` } })
    }
    if (request.method === 'GET' && /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?checkout\/success$/i.test(path)
      && [...url.searchParams.keys()].some(key => key !== 'order')) {
      const order = url.searchParams.get('order'), query = order ? `?${new URLSearchParams({ order })}` : ''
      return new Response(null, { status: 302, headers: { Location: `${path}${query}`, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } })
    }
    if (input.production && /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?checkout\/mock$/i.test(path)) return new Response(null, { status: 404, headers: { 'X-Robots-Tag': 'noindex' } })
    // 只有独立API转发模式读取精确SEO端点；不带用户query，也不扩大到其它txt路径。
    if (api && share.kind === 'forward' && seoPaths.has(path)) {
      if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
      return forwardPublicRequest(new URL(path, api), { method: request.method, redirect: 'manual',
        credentials: 'omit', headers: { Accept: '*/*' } }, share.transport)
    }
    const asset = await assets(request)
    if (asset) return asset
    if (SHARE_PAGE.test(path)) {
      if (render) return (await render(request))!
      if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
      if (share.kind !== 'forward' || !api) throw new Error('Missing fixed share origin')
      const upstream = new URL(`${path}${url.search}`, api)
      // 不转发Cookie/Authorization/Host，公开分享无会话依赖，也不能借路径代理其它API。
      const response = await forwardPublicRequest(upstream, { method: request.method, redirect: 'manual', credentials: 'omit',
        headers: { Accept: 'text/html' } }, share.transport)
      const headers = new Headers(response.headers)
      headers.set('Cache-Control', 'no-store'); headers.set('X-Robots-Tag', 'noindex')
      return new Response(request.method === 'HEAD' ? null : response.body, { status: response.status, headers })
    }
    // null表示后端域路由：网站不泛代理/api/media，真实NativeHost另组装。
    return await staticPage(request) ?? new Response(null, { status: 404 })
  }
  return async (request: Request) => {
    const response = await route(request), headers = new Headers(response.headers)
    headers.set('X-Content-Type-Options', 'nosniff')
    headers.set('X-Frame-Options', 'SAMEORIGIN')
    headers.set('Permissions-Policy', PERMISSIONS_POLICY)
    // 支付query脱敏302刻意使用no-referrer，不能被通用默认值覆盖。
    if (!headers.has('Referrer-Policy')) headers.set('Referrer-Policy', 'strict-origin-when-cross-origin')
    return new Response(response.body, { status: response.status, headers })
  }
}
