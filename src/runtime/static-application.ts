import { site } from '../config/site'
import { privateShellFor } from '../shared/private-shells'
import type { StaticHeaderPage } from './static-header-manifest'

const CONTENT_TYPES: Record<string, string> = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif', '.mp4': 'video/mp4', '.webm': 'video/webm', '.woff2': 'font/woff2' }
const BACKEND = /^\/(?:api|media|i|s)(?:\/|$)|^\/(?:zh\/)?v(?:\/|$)|^\/(?:robots\.txt|sitemap\.xml)$/
const missing = () => new Response(null, { status: 404 })

/** 共用有限静态路由；存储只提供构建相对路径，缺失与读取失败分开处理。 */
export function createStaticApplication(pages: ReadonlyMap<string, StaticHeaderPage>, read: (file: string) => Promise<Uint8Array<ArrayBuffer> | null>, options: { developmentCheckout?: boolean } = {}) {
  return async (request: Request): Promise<Response | null> => {
    const pathname = new URL(request.url).pathname
    if (BACKEND.test(pathname) || pathname === '/llms.txt' || site.seo.indexNowKey && pathname === `/${site.seo.indexNowKey}.txt`) return null
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
    if (/%|\\|\/\//.test(pathname) || pathname.split('/').some(part => part === '.' || part === '..')) return missing()
    const clean = pathname === '/' ? '/' : pathname.replace(/\/$/, '')
    const shell = privateShellFor(clean, options.developmentCheckout), page = pages.get(clean) ?? (shell ? pages.get(shell) : undefined)
    let file: string, headers: Headers
    if (page) {
      file = page.file
      headers = new Headers({ ...page.headers, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': shell || clean.startsWith('/_shells/') ? 'private, no-store' : 'no-cache' })
    } else {
      if (!/^\/(?:assets|demo)\/.+/.test(clean) && !['/og.png', '/favicon.svg'].includes(clean)) return missing()
      const type = CONTENT_TYPES[clean.slice(clean.lastIndexOf('.'))]
      if (!type) return missing()
      file = clean.slice(1)
      headers = new Headers({ 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': clean.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'public, max-age=604800' })
    }
    const bytes = await read(file)
    if (!bytes) return missing()
    // HEAD与GET使用同一构建声明，不丢弃安全头和长度。
    headers.set('Referrer-Policy', 'strict-origin-when-cross-origin')
    headers.set('X-Frame-Options', 'SAMEORIGIN')
    headers.set('Content-Length', String(bytes.byteLength))
    return new Response(request.method === 'HEAD' ? null : bytes, { headers })
  }
}
