import { forwardPublicRequest } from './public-forward'
import { publicOrigin } from '../shared/urls'
import { createStaticApplication } from './static-application'
import { parseStaticHeaderManifest } from './static-header-manifest'
import { createWebsiteRouter } from './website-router'

export interface FrontendEnvironment {
  ASSETS: { fetch(request: Request): Promise<Response> }
  SITE_URL: string
  API_URL: string
  APP_ENV: string
}

/** Cloudflare仅提供静态读取与有限公开转发；不持有数据库、会话或API凭据。 */
export async function createCloudflareFrontend(env: FrontendEnvironment, transport: typeof fetch = fetch) {
  const website = publicOrigin(env.SITE_URL), api = publicOrigin(env.API_URL)
  if (website === api) throw new Error('Static frontend requires distinct website and API origins')
  const read = async (file: string): Promise<Uint8Array<ArrayBuffer> | null> => {
    const response = await env.ASSETS.fetch(new Request(new URL(`/${file}`, 'https://static.invalid')))
    if (response.status === 404) return null
    if (!response.ok) throw new Error('Static asset binding failed')
    return new Uint8Array(await response.arrayBuffer())
  }
  const manifest = await read('static-security-headers.json')
  if (!manifest) throw new Error('Missing static header manifest')
  const staticPage = createStaticApplication(parseStaticHeaderManifest(new TextDecoder().decode(manifest)), read, {
    developmentCheckout: env.APP_ENV === 'development',
  })
  // 固定origin和固定路径集；不带Cookie、Authorization、Host或客户端query。
  const forward = async (request: Request) => {
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
    return forwardPublicRequest(new URL(new URL(request.url).pathname, api), {
      method: request.method, redirect: 'manual', credentials: 'omit', headers: { Accept: '*/*' },
    }, transport)

  }
  return createWebsiteRouter({
    production: ['staging', 'production'].includes(env.APP_ENV),
    share: { kind: 'forward', apiOrigin: api, transport },
    staticPage,
    assets: async request => {
      const path = new URL(request.url).pathname
      if (!path.startsWith('/backend-assets/')) return null
      if (!/^\/backend-assets\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.(?:js|css|woff2|png|svg|webp|avif)$/.test(path)
        || path.split('/').some(part => part === '.' || part === '..')) return new Response(null, { status: 404 })
      return forward(request)
    },
  })
}
