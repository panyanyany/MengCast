import type { HttpAppContext } from '../http-context'
import { resolveHttpDependencies, type HttpDependencies } from '../http-dependencies'
import type { Context } from 'hono'
import { Hono } from 'hono'
import type { AdminGenerationQueryStore } from '../admin-generation-query-store'
import { pageParams, requireAdmin } from '../http'

import { failGeneration, type GenerationFailureDependencies } from '../generation-failure'
import type { AdminAuditStore } from '../admin-audit-store'
import { ApiError, createId, nowIso } from '../util'

/** 原生查询与具体媒体HTTP能力整组注入，写操作不挂在这个只读工厂。 */
export interface AdminGenerationQueryDependencies {
  store: AdminGenerationQueryStore
  serveObject(key: string, request: Request, options: { cacheControl: string; downloadName?: string }): Promise<Response>
}
/** 每个GET及隐式HEAD先鉴权；只读工厂不包含Workers写入回退。 */
export function createAdminGenerationQueryRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<AdminGenerationQueryDependencies, E>) {
  const routes = new Hono<E>()
  const dependencies = (c: Context<E>): AdminGenerationQueryDependencies => resolveHttpDependencies(provided, c)
  routes.get('/generations', async c => {
    requireAdmin(c)
    const { limit, offset } = pageParams(c)
    return c.json(await dependencies(c).store.list({ status: c.req.query('status'), q: c.req.query('q'), limit, offset }))
  })
  routes.get('/generations/:id/video', async c => {
    requireAdmin(c)
    const deps = dependencies(c)
    const key = await deps.store.findOutputKey(c.req.param('id'))
    if (!key) throw new ApiError(404, 'not_ready')
    // 原Request保留Range、HEAD与条件头，原Response保留状态、元数据和流。
    return deps.serveObject(key, c.req.raw, { cacheControl: 'private, no-store' })
  })
  return routes
}

/** 失败服务与独立动作审计整组注入，不允许原生宿主回退D1。 */
export interface AdminGenerationActionDependencies {
  failure: GenerationFailureDependencies
  audit: AdminAuditStore
}

/** 原子失败退款先提交，changed才通知；每个后台动作随后独立审计。 */
export function createAdminGenerationActionRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<AdminGenerationActionDependencies, E>) {
  const routes = new Hono<E>()
  routes.post('/generations/:id/fail', async c => {
    const admin = requireAdmin(c)
    const id = c.req.param('id')
    const deps: AdminGenerationActionDependencies = resolveHttpDependencies(provided, c)
    await failGeneration(deps.failure, id, 'admin_failed', 'Marked failed by admin')
    // 通知或审计失败不能撤销已提交退款；重复/终态/缺失仍沿旧动作审计契约。
    await deps.audit.append({ auditId: createId('aud'), adminUserId: admin.id, action: 'generation.fail',
      targetType: 'generation', targetId: id, now: nowIso() })
    return c.json({ ok: true })
  })
  return routes
}

// 默认Workers组合完整入口；原生只读宿主只挂查询工厂。
