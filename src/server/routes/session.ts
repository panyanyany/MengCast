import type { HttpAppContext } from '../http-context'
import { resolveHttpDependencies, type HttpDependencies } from '../http-dependencies'
import { Hono } from 'hono'
import type { ClientConfig, PublicUser } from '#/shared/contracts'
import { publicUser } from '../auth'
import { publicNotice, type RuntimeSettings } from '../settings'

/** 公开配置只有普通数据，身份由上游实际会话中间件逐请求读取。 */
export interface SessionRouteDependencies {
  loadSettings(): Promise<RuntimeSettings>
  config: Omit<ClientConfig, 'notice'>
}

/** Workers配置仅在默认入口适配，不把Env传给原生路由业务。 */

/** 读取当前设置及当前身份，依赖故障必须交给统一错误边界，不伪造匿名成功。 */
export function createSessionRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<SessionRouteDependencies, E>) {
  const routes = new Hono<E>()
  routes.get('/api/me', async c => {
    const user = c.get('user')
    const deps = resolveHttpDependencies(provided, c)
    const settings = await deps.loadSettings()
    const config: ClientConfig = { googleClientId: deps.config.googleClientId, devLogin: deps.config.devLogin,
      turnstileSiteKey: deps.config.turnstileSiteKey, paymentProvider: settings.paymentProvider || deps.config.paymentProvider, notice: publicNotice(settings) }
    const current: PublicUser | null = user ? publicUser(user) : null
    return c.json({ user: current, config })
  })
  return routes
}
