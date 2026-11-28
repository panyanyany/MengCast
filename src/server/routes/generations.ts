import type { Context } from 'hono'
import type { HttpAppContext } from '../http-context'
import { resolveHttpDependencies, type HttpDependencies } from '../http-dependencies'
import { Hono } from 'hono'
import { site } from '#/config/site'
import { pageParams, publicGeneration, requireUser } from '../http'

import { assertShareable, loadShare, readSharePoster, startShare, stopShare, type ShareDependencies } from '../shares'
import { ApiError, nowIso } from '../util'

export interface GenerationRouteDependencies extends ShareDependencies {
  serveObject(key: string, request: Request, options: { cacheControl: string; downloadName?: string }): Promise<Response>
  deleteObjects(keys: string[]): Promise<void>
  limitPosterUpload(userId: string): Promise<void>
}

/** 默认 Workers 入口延迟装配具体能力，公开查询不提前要求审核配置。 */

/** 宿主负责会话、CSRF 和错误边界；路由只组合归属查询、分享与对象能力。 */
export function createGenerationRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<GenerationRouteDependencies, E>) {
  const routes = new Hono<E>()
  const dependencies = (c: Context<E>) => resolveHttpDependencies(provided, c)
  /** 所有私有操作统一限定可信会话账户，不能按请求参数选择所有者。 */
  async function ownGeneration(c: Context<E>, id: string) {
    const user = requireUser(c)
    const row = await dependencies(c).store.findOwned(id, user.id)
    if (!row) throw new ApiError(404, 'not_found')
    return row
  }
  routes.get('/api/generations', async (c) => {
    const user = requireUser(c)
    const { limit, offset } = pageParams(c, 24)
    const rows = await dependencies(c).store.listOwned(user.id, limit, offset)
    return c.json({ generations: rows.map(publicGeneration) })
  })
  routes.get('/api/generations/:id', async (c) => {
    return c.json({ generation: publicGeneration(await ownGeneration(c, c.req.param('id'))) })
  })
  routes.get('/api/generations/:id/video', async (c) => {
    const row = await ownGeneration(c, c.req.param('id'))
    if (row.removed_at) throw new ApiError(410, 'media_removed')
    if (row.expired_at) throw new ApiError(410, 'media_expired')
    if (row.status !== 'succeeded' || !row.output_r2_key) throw new ApiError(404, 'not_ready')
    // 下载名保留 AI 标记与任务 id，二次传播后仍可定位。
    return dependencies(c).serveObject(row.output_r2_key, c.req.raw, {
      cacheControl: 'private, max-age=3600',
      downloadName: c.req.query('download') === '1' ? `${site.brandName.replace(/\s+/g, '-').toLowerCase()}-ai-video-${row.id}.mp4` : undefined,
    })
  })
  routes.delete('/api/generations/:id', async (c) => {
    const row = await ownGeneration(c, c.req.param('id'))
    if (row.status === 'queued' || row.status === 'processing') throw new ApiError(409, 'generation_in_progress')
    const deps = dependencies(c)
    const keys = [row.output_r2_key, row.share_poster_key].filter((key): key is string => Boolean(key))
    if (keys.length) await deps.deleteObjects(keys)
    if (!await deps.store.deleteOwned({ userId: row.user_id, generationId: row.id, now: nowIso() })) throw new ApiError(404, 'not_found')
    return c.json({ ok: true })
  })
  routes.post('/api/generations/:id/share', async (c) => {
    const row = await ownGeneration(c, c.req.param('id'))
    assertShareable(row)
    const deps = dependencies(c)
    if (c.req.header('content-length') !== '0') await deps.limitPosterUpload(row.user_id)
    const poster = await readSharePoster(deps, c.req.raw)
    return c.json({ shareId: await startShare(deps, row, poster) })
  })
  routes.delete('/api/generations/:id/share', async (c) => {
    const row = await ownGeneration(c, c.req.param('id'))
    if (row.share_id) await stopShare(dependencies(c), row)
    return c.json({ ok: true })
  })
  routes.get('/api/shares/:shareId', async (c) => {
    c.header('Cache-Control', 'no-store')
    return c.json({ share: await loadShare(dependencies(c), c.req.param('shareId')) })
  })
  return routes
}

