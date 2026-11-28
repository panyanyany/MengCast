import { contentSecurityPolicy, createNonce, PERMISSIONS_POLICY } from './csp'
import { SHARE_PAGE, shareHttpStatus, type ShareView } from './shares'

export interface ShareRendererDependencies {
  readShare(id: string): Promise<ShareView>
  render(request: Request, context: { nonce: string; share: ShareView }): Promise<Response>
}

/** 只渲染明确分享路径；公开页和私人页由静态宿主持有，不授予通用SSR资格。 */
export function createShareRenderer(dependencies: ShareRendererDependencies) {
  return async (request: Request): Promise<Response | null> => {
    const match = new URL(request.url).pathname.match(SHARE_PAGE)
    if (!match) return null
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
    const share = await dependencies.readShare(match[1]!), nonce = createNonce()
    // HEAD也查询同一真实资格和渲染头，最终只丢正文，不回退缺失页面或吞依赖故障。
    const response = await dependencies.render(request, { nonce, share })
    const headers = new Headers(response.headers)
    headers.set('X-Robots-Tag', 'noindex')
    headers.set('Cache-Control', 'no-store')
    headers.set('Content-Security-Policy-Report-Only', contentSecurityPolicy(nonce))
    headers.set('X-Content-Type-Options', 'nosniff')
    headers.set('Referrer-Policy', 'strict-origin-when-cross-origin')
    headers.set('X-Frame-Options', 'SAMEORIGIN')
    headers.set('Permissions-Policy', PERMISSIONS_POLICY)
    if (request.method === 'HEAD') await response.body?.cancel()
    return new Response(request.method === 'HEAD' ? null : response.body, {
      status: response.status === 200 ? shareHttpStatus(share) : response.status, headers,
    })
  }
}
