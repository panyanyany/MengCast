import type { HttpAppContext } from '../http-context'
import { resolveHttpDependencies, type HttpDependencies } from '../http-dependencies'
import type { AdminAdjustmentStore } from '../admin-credit-store'
import type { AdminUserMutationStore } from '../admin-user-mutation-store'

import type { AdminUserQueryStore } from '../admin-user-query-store'

import { Hono } from 'hono'
import { adjustAdminCredits, type AdminAdjustmentInput } from '../admin-credit-adjustment'
import { pageParams, publicGeneration, readJson, requireAdmin } from '../http'

import { ApiError, nowIso } from '../util'

/** 只读工厂可独立装配原生查询；权限检查必须先于能力使用。 */
export function createAdminUserQueryRoutes<E extends HttpAppContext = HttpAppContext>(store: HttpDependencies<AdminUserQueryStore, E>) {
  const routes = new Hono<E>()
  routes.get('/users', async (c) => {
    requireAdmin(c)
    const { limit, offset } = pageParams(c)
    const users = await (resolveHttpDependencies(store, c)).listUsers({
      q: c.req.query('q'), status: c.req.query('status'), role: c.req.query('role'),
      paying: c.req.query('paying'), sort: c.req.query('sort'), limit, offset,
    })
    return c.json({ users })
  })
  routes.get('/users/:id', async (c) => {
    requireAdmin(c)
    const detail = await (resolveHttpDependencies(store, c)).findUserDetail(c.req.param('id'))
    if (!detail) throw new ApiError(404, 'not_found')
    return c.json({ ...detail, generations: detail.generations.map((g) => ({ ...publicGeneration(g), errorMessage: g.error_message })) })
  })
  return routes
}

/** 写工厂只接受具体原子能力，HTTP负责既有验证与可信身份，不二次写审计。 */
export function createAdminUserMutationRoutes<E extends HttpAppContext = HttpAppContext>(dependencies: HttpDependencies<{ mutations: AdminUserMutationStore; adjustment: AdminAdjustmentStore }, E>) {
  const routes = new Hono<E>()
  routes.post('/users/:id/credits', async (c) => {
    const admin = requireAdmin(c)
    const id = c.req.param('id')
    const body = await readJson<AdminAdjustmentInput>(c)
    await adjustAdminCredits(resolveHttpDependencies(dependencies, c).adjustment, admin.id, id, body)
    return c.json({ ok: true })
  })
  routes.post('/users/:id/status', async (c) => {
    const admin = requireAdmin(c)
    const id = c.req.param('id')
    const { status } = await readJson<{ status: 'active' | 'banned' }>(c)
    if (status !== 'active' && status !== 'banned') throw new ApiError(400, 'invalid_status')
    if (id === admin.id) throw new ApiError(400, 'cannot_change_self')
    await (resolveHttpDependencies(dependencies, c).mutations).setStatus({
      adminUserId: admin.id, targetUserId: id, status, now: nowIso(),
    })
    return c.json({ ok: true })
  })
  routes.post('/users/:id/role', async (c) => {
    const admin = requireAdmin(c)
    const id = c.req.param('id')
    const { role } = await readJson<{ role: 'user' | 'admin' }>(c)
    if (role !== 'user' && role !== 'admin') throw new ApiError(400, 'invalid_role')
    if (id === admin.id) throw new ApiError(400, 'cannot_change_self')
    await (resolveHttpDependencies(dependencies, c).mutations).setRole({
      adminUserId: admin.id, targetUserId: id, role, now: nowIso(),
    })
    return c.json({ ok: true })
  })
  return routes
}

// 默认D1逐请求装配；原生读写工厂可独立提供真实平台依赖。
