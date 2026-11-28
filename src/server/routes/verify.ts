import { Hono } from 'hono'
import { site } from '#/config/site'
import { GENERATION_ID_PATTERN } from '#/lib/xmp'
import { videoModelName } from '../video/model-name'
import { ApiError } from '../util'
import { resolveHttpDependencies, type HttpDependencies } from '../http-dependencies'
import type { HttpAppContext } from '../http-context'

export interface VerifyDependencies {
  limit(request: Request): Promise<void>
  find(id: string): Promise<{ provider: string; created_at: string; completed_at: string | null } | null>
}
/** 只公开仍可用成片的来源，不区分删除/下架/未知，更不返回账户信息。 */
export function createVerifyRoutes<E extends HttpAppContext>(provided: HttpDependencies<VerifyDependencies,E>) {
  return new Hono<E>().get('/api/verify/:id', async c => {
    if (!site.aiMetadata.enabled) throw new ApiError(404,'not_found')
    const deps = resolveHttpDependencies(provided,c)
    await deps.limit(c.req.raw)
    const id = c.req.param('id'), row = GENERATION_ID_PATTERN.test(id) ? await deps.find(id) : null
    c.header('Cache-Control','no-store')
    if (!row) return c.json({ found: false })
    return c.json({ found: true,brand: site.brandName,createdAt: row.completed_at ?? row.created_at,model: videoModelName(row.provider),provider: row.provider })
  })
}
