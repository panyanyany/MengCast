import type { HttpAppContext } from '../http-context'
import { resolveHttpDependencies, type HttpDependencies } from '../http-dependencies'
import { Hono } from 'hono'
import type { AdminTakedownQueryStore } from '../admin-takedown-query-store'

import { pageParams, readJson, requireAdmin } from '../http'
import { resolveTakedown, type TakedownResolutionDependencies } from '../takedown-resolution'
import { applyTakedownResolutionEffects, type TakedownResolutionEffectsDependencies } from '../takedown-resolution-effects'

import { ApiError, createId, nowIso } from '../util'

/** 只读入口完整注入原生查询；默认Workers按请求装配D1。 */
export function createAdminTakedownQueryRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<{ store: AdminTakedownQueryStore }, E>) {
  const routes = new Hono<E>()
  routes.get('/takedowns', async c => {
    requireAdmin(c)
    const store = resolveHttpDependencies(provided, c).store
    return c.json({ takedowns: await store.list({ ...pageParams(c), status: c.req.query('status') ?? 'open' }) })
  })
  return routes
}

/** 动作只接完整领域能力；默认Workers在请求边界桥接真实D1、R2和通知。 */
export function createAdminTakedownActionRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<{
  resolution: TakedownResolutionDependencies
  effects: TakedownResolutionEffectsDependencies
}, E>) {
  const routes = new Hono<E>()
  routes.post('/takedowns/:id/resolve', async c => {
    const admin = requireAdmin(c)
    const body = await readJson<{ action: string; generationId: string; note: string }>(c)
    const note = body.note?.trim().slice(0, 1000) || null
    const generationId = body.generationId?.trim() || null
    if (body.action !== 'remove' && body.action !== 'reject') throw new ApiError(400, 'invalid_action')
    const deps = resolveHttpDependencies(provided, c)
    // 不预查当前举报或来源；持久认领负责恢复并保留冻结身份与目标。
    const result = await resolveTakedown(deps.resolution, { reportId: c.req.param('id'),
      action: body.action, generationId, note, adminId: admin.id, now: nowIso() })
    if (result.kind !== 'completed' && result.kind !== 'existing') {
      if (result.kind === 'conflict' || result.kind === 'already_resolved') throw new ApiError(409, 'already_resolved')
      const status = result.kind === 'not_found' || result.kind === 'generation_not_found' ? 404 : 400
      throw new ApiError(status, result.kind)
    }
    // 只有实际完成赢家提交后审计并通知；最终重放不补发或猜测首次统计。
    if (result.kind === 'completed') {
      await applyTakedownResolutionEffects(deps.effects, result, { auditId: createId('aud'), now: nowIso() })
    }
    const status = result.operation.action === 'remove' ? 'removed' : 'rejected'
    return result.kind === 'completed' && result.action === 'remove'
      ? c.json({ ok: true, status, generations: result.generations, uploads: result.uploads, blocked: result.blocked })
      : c.json({ ok: true, status })
  })
  return routes
}

/** 默认Workers组合原查询和持久动作，原生宿主可分别装配完整能力。 */
