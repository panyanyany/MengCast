import type { HttpAppContext } from '../http-context'
import { resolveHttpDependencies, type HttpDependencies } from '../http-dependencies'
import { Hono } from 'hono'
import { deleteCookie } from 'hono/cookie'
import { type AccountExportStore } from '../accounts/export-store'
import { deleteAccount, type AccountDeletionDependencies } from '../account-deletion'
import { exportFileName, exportUserData } from '../account-export'

import { requireUser } from '../http'

/** 原生导出必须提供本人快照与显式限流，不从Env隐式补齐部分能力。 */
export interface AccountExportRouteDependencies {
  store: AccountExportStore
  limit(key: string): Promise<void>
}

/** 默认Workers按请求装配D1和原AUTH_LIMITER，不冻结为启动时配置。 */

/** 会话身份只来自可信宿主；GET/HEAD先鉴权和限流，再读取本人完整快照。 */
export function createAccountExportRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<AccountExportRouteDependencies, E>) {
  const routes = new Hono<E>()
  routes.get('/api/account/export', async (c) => {
    const user = requireUser(c)
    const deps = resolveHttpDependencies(provided, c)
    await deps.limit(`export:${user.id}`)
    const data = await exportUserData({ store: deps.store }, user.id)
    c.header('Content-Disposition', `attachment; filename="${exportFileName()}"`)
    c.header('Cache-Control', 'private, no-store')
    return c.json(data)
  })
  return routes
}

/** 注销依赖完整领域能力和明确cookie政策，不隐式读取native宿主的Worker绑定。 */
export interface AccountDeleteRouteDependencies extends AccountDeletionDependencies {
  cookieName: string
  secureCookie: boolean
}

/** Workers只适配D1、R2分页与Cookie配置，领域注销顺序仍由deleteAccount管理。 */

/** 宿主验证会话及CSRF；全部领域步骤成功后才清Cookie，失败保留原错。 */
export function createAccountDeleteRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<AccountDeleteRouteDependencies, E>) {
  const routes = new Hono<E>()
  routes.delete('/api/account', async (c) => {
    const user = requireUser(c)
    const deps = resolveHttpDependencies(provided, c)
    await deleteAccount(deps, user.id)
    // 数据库事务已撤销全部会话；成功响应只清浏览器cookie，不在事务外再次写数据库。
    deleteCookie(c, deps.cookieName, { path: '/', secure: deps.secureCookie })
    return c.json({ ok: true })
  })
  return routes
}

/** 显式native组合同时提供导出和注销能力，避免局部能力回退到D1。 */
export function createAccountRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<{ export: AccountExportRouteDependencies; deletion: AccountDeleteRouteDependencies }, E>) {
  const routes = new Hono<E>()
  routes.route('/', createAccountExportRoutes<E>(c => resolveHttpDependencies(provided, c).export))
  routes.route('/', createAccountDeleteRoutes<E>(c => resolveHttpDependencies(provided, c).deletion))
  return routes
}

/** 现有应用继续挂默认Workers完整原生组合。 */

