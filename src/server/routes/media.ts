import type { HttpAppContext } from '../http-context'
import { resolveHttpDependencies, type HttpDependencies } from '../http-dependencies'
import { Hono } from 'hono'
import type { GenerationAccessStore } from '../generations/access-store'

import type { GenerationRow } from '../domain/rows'

/** 公共媒体仅依赖具体定位、签名验证与对象响应，不需要浏览器会话。 */
export interface MediaRouteDependencies {
  store: GenerationAccessStore
  findShared(shareId: string): Promise<GenerationRow | null>
  verifyUpload(id: string, exp: string | null, sig: string | null): Promise<boolean>
  serveObject(key: string, request: Request, options: { cacheControl: string }): Promise<Response>
}

/** Workers 默认入口保留原签名配置和流实现；原生宿主提供自己的具体能力。 */

/** 分享状态每次读取数据库；签名和对象响应的原始错误交给宿主边界。 */
export function createMediaRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<MediaRouteDependencies, E>) {
  const routes = new Hono<E>()
  routes.get('/media/templates/:file', async (c) => {
    const file = c.req.param('file')
    if (!/^[\w.-]+$/.test(file)) return c.notFound()
    const deps = resolveHttpDependencies(provided, c)
    return deps.serveObject(`templates/${file}`, c.req.raw, { cacheControl: 'public, max-age=86400' })
  })
  routes.get('/media/uploads/:id', async (c) => {
    const deps = resolveHttpDependencies(provided, c)
    const id = c.req.param('id')
    if (!(await deps.verifyUpload(id, c.req.query('exp') ?? null, c.req.query('sig') ?? null))) {
      return c.text('Forbidden', 403)
    }
    const upload = await deps.store.findUpload(id)
    if (!upload || upload.expired_at) return c.notFound()
    return deps.serveObject(upload.r2_key, c.req.raw, { cacheControl: 'private, max-age=600' })
  })
  routes.get('/media/shares/:shareId/:file{video|poster\\.jpg}', async (c) => {
    const deps = resolveHttpDependencies(provided, c)
    const row = await deps.findShared(c.req.param('shareId'))
    c.header('X-Robots-Tag', 'noindex')
    if (!row) return c.text('Not found', 404)
    if (row.removed_at || row.expired_at || row.status !== 'succeeded' || !row.output_r2_key) return c.text('Gone', 410)
    const key = c.req.param('file') === 'video' ? row.output_r2_key : row.share_poster_key
    if (!key) return c.text('Not found', 404)
    const response = await deps.serveObject(key, c.req.raw, { cacheControl: 'public, max-age=300' })
    response.headers.set('X-Robots-Tag', 'noindex')
    return response
  })
  return routes
}

// 默认导出沿用原应用挂载方式，具体工厂供原生数据库宿主装配。
