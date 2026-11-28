import { createStartHandler, defaultStreamHandler } from '@tanstack/react-start/server'
import { createServerEntry } from '@tanstack/react-start/server-entry'
import type { PublicBuildConfiguration } from '../shared/public-configuration'
import { isStaticPublicPath } from './static-pages'
import { privateShellFor } from '../shared/private-shells'
import { createWebsiteRouter } from '../runtime/website-router'
import { forwardPublicRequest } from '../runtime/public-forward'

declare const __PUBLIC_CONFIGURATION__: Readonly<PublicBuildConfiguration>
const render = createStartHandler(defaultStreamHandler)

/** 仅开发使用真实Start渲染，保留有限私人路径和HMR；构建仍使用严格公开预渲染入口。 */
export default createServerEntry({
  fetch(request, options) {
    const api = __PUBLIC_CONFIGURATION__.apiUrl
    const app = createWebsiteRouter({ production: false, share: { kind: 'forward', apiOrigin: api },
      staticPage: async incoming => {
        const path = new URL(incoming.url).pathname, privatePage = privateShellFor(path, true) !== null
        if (!isStaticPublicPath(path) && !privatePage) return null
        if (!['GET', 'HEAD'].includes(incoming.method)) return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
        const response = await render(incoming, options)
        if (!privatePage) return response
        // 私人页面只做客户端会话加载；开发环境也不允许共享缓存或索引。
        const headers = new Headers(response.headers)
        headers.set('Cache-Control', 'no-store'); headers.set('X-Robots-Tag', 'noindex, nofollow')
        return new Response(response.body, { status: response.status, headers })
      },
      assets: async incoming => {
        const path = new URL(incoming.url).pathname
        if (!path.startsWith('/backend-assets/')) return null
        if (!/^\/backend-assets\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.(?:js|css|woff2|png|svg|webp|avif)$/.test(path)) return new Response(null, { status: 404 })
        if (!['GET', 'HEAD'].includes(incoming.method)) return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
        // 配套分享资源只向固定API读取，不转发客户端身份、query或任意URL。
        return forwardPublicRequest(new URL(path, api), { method: incoming.method, redirect: 'manual',
          credentials: 'omit', headers: { Accept: '*/*' } })
      },
    })
    return app(request)
  },
})
