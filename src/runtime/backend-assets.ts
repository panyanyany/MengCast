import { lstat, readFile, realpath } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'

const TYPES: Record<string, string> = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.avif': 'image/avif' }

/** 只开放配套client/backend-assets；不把整个动态client或服务端目录当静态磁盘。 */
export async function createBackendAssetHandler(clientDirectory: string) {
  const root = await realpath(resolve(clientDirectory, 'backend-assets'))
  return async (request: Request): Promise<Response | null> => {
    const pathname = new URL(request.url).pathname
    if (!pathname.startsWith('/backend-assets/')) return null
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
    const key = pathname.slice('/backend-assets/'.length), type = TYPES[extname(key)]
    if (!type || /[%\\]/.test(key) || key.split('/').some(part => !part || part === '.' || part === '..')) return new Response(null, { status: 404 })
    try {
      let current = root
      for (const part of key.split('/')) {
        current = resolve(current, part)
        if ((await lstat(current)).isSymbolicLink()) return new Response(null, { status: 404 })
      }
      const file = await realpath(current), inside = relative(root, file)
      if (inside.startsWith(`..${sep}`) || inside === '..' || isAbsolute(inside)) return new Response(null, { status: 404 })
      const bytes = new Uint8Array(await readFile(file))
      return new Response(request.method === 'HEAD' ? null : bytes, { headers: {
        'Content-Type': type, 'Content-Length': String(bytes.byteLength), 'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'SAMEORIGIN',
      } })
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return new Response(null, { status: 404 })
      throw error
    }
  }
}
