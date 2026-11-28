import { Hono } from 'hono'
import { endSession, type SessionRevocationDependencies } from '../auth'
import type { HttpAppContext } from '../http-context'
import { resolveHttpDependencies, type HttpDependencies } from '../http-dependencies'

/** 注销只撤销当前实际会话并清Cookie，不隐式挂载其它登录路径。 */
export function createLogoutRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<SessionRevocationDependencies, E>) {
  const routes = new Hono<E>()
  routes.post('/logout', async c => {
    await endSession(c, resolveHttpDependencies(provided, c))
    return c.json({ ok: true })
  })
  return routes
}
