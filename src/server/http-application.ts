import { postgresErrorLogValue } from './postgres-diagnostics'
import { ATTRIBUTION_HEADER } from '#/shared/attribution-contract'
import { Hono, type Context } from 'hono'
import { cors } from 'hono/cors'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { CLIENT_ERROR_PATH } from './client-error'
import { CSP_REPORT_PATH } from './csp'
import { WebhookVerificationError } from './payments/types'
import type { HttpAppContext } from './http-context'
import type { UserRow } from './domain/rows'
import { ApiError, nowIso } from './util'
import { RedisUnavailableError } from './platform/redis-errors'

/** 所有产品路由组必需；原生装配不得通过缺组悄悄省略已有产品能力。 */
export interface ApplicationRouters<E extends HttpAppContext = HttpAppContext> {
  diagnostics: Hono<E>
  session: Hono<E>
  auth: Hono<E>
  generationCreate: Hono<E>
  generations: Hono<E>
  credits: Hono<E>
  checkout: Hono<E>
  subscriptions: Hono<E>
  orders: Hono<E>
  mockPayments: Hono<E>
  webhooks: Hono<E>
  contact: Hono<E>
  account: Hono<E>
  devMaintenance: Hono<E>
  admin: Hono<E>
  seo: Hono<E>
  media: Hono<E>
}
export interface HttpSecurity {
  trustedOrigins: readonly string[]
  readSession(request: Request): Promise<UserRow | null>
}
export interface ApplicationReadiness {
  ok: boolean
  live: true
  dependencies: { database: 'ready' | 'unavailable'; redis?: 'ready' | 'unavailable' }
}
export interface ApplicationDependencies<E extends HttpAppContext = HttpAppContext> {
  health?(context: Context<E>): Promise<ApplicationReadiness>
  routers: ApplicationRouters<E>
  // Workers绑定按请求才可用；原生必须提供启动时固定数据，不读取Host/XFF。
  security: HttpSecurity | ((context: Context<E>) => HttpSecurity)
}
const callbackPaths = new Set(['waffo', 'dodo', 'stripe', 'fal', 'yir', 'nanoapi'].map(provider => `/api/webhooks/${provider}`))

/** 仅接受已经规范化的 HTTP(S) origin，不接受路径、凭据或隐式通配符。 */
function validatedSecurity(security: HttpSecurity): HttpSecurity {
  const origins = security.trustedOrigins.map(value => {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || value !== url.origin || url.username || url.password) {
      throw new Error('Invalid trusted origin')
    }
    return url.origin
  })
  if (!origins.length) throw new Error('Trusted origins are required')
  return { trustedOrigins: origins, readSession: security.readSession }
}

/** 共用错误边界保留原异常给日志；未知错误不转换成匿名或业务成功。 */
function installErrorBoundary<E extends HttpAppContext>(app: Hono<E>) {
  app.onError((error, c) => {
    if (error instanceof ApiError) {
      const status = error.status as ContentfulStatusCode
      if (error.status >= 500) {
        console.error(`[api] ${c.req.method} ${c.req.path} ${error.code}`, error)
        if (c.get('user')?.role !== 'admin') return c.json({ error: error.code }, status)
      }
      return c.json({ error: error.code, message: error.message }, status)
    }
    if (error instanceof WebhookVerificationError) {
      console.warn('webhook rejected:', error.message)
      return c.json({ error: 'invalid_webhook' }, 401)
    }
    console.error(postgresErrorLogValue(error))
    // 仅映射适配器明确分类的依赖故障；程序/协议异常仍为500，日志保留原cause与stack。
    return c.json({ error: 'internal_error' }, error instanceof RedisUnavailableError ? 503 : 500)
  })
}

/** 原生可独立复用安全边界，测试无需构造假的完整产品路由组。 */
export function installHttpSecurity<E extends HttpAppContext>(app: Hono<E>, provided: ApplicationDependencies<E>['security']) {
  const fixed = typeof provided === 'function' ? null : validatedSecurity(provided)
  installErrorBoundary(app)
  // CORS包围错误边界后的响应；预检无需读会话，外部来源不会获得浏览器读取权限。
  app.use('/api/*', async (c, next) => {
    const security = fixed ?? validatedSecurity(typeof provided === 'function' ? provided(c) : provided)
    return cors({ origin: [...security.trustedOrigins], credentials: true,
      allowMethods: ['GET', 'HEAD', 'POST', 'DELETE'], allowHeaders: ['Content-Type', ATTRIBUTION_HEADER],
      exposeHeaders: ['Content-Range', 'Accept-Ranges'] })(c, next)
  })
  app.use('/api/*', async (c, next) => {
    const security = fixed ?? validatedSecurity(typeof provided === 'function' ? provided(c) : provided)
    const external = callbackPaths.has(c.req.path) || c.req.path === CSP_REPORT_PATH || c.req.path === CLIENT_ERROR_PATH
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && !external) {
      const origin = c.req.header('origin')
      if (!origin || !security.trustedOrigins.includes(origin)) throw new ApiError(403, 'bad_origin')
    }
    // 健康探针不依赖会话数据库；DB不可用时仍必须返回依赖503而非会话500。
    const healthProbe = c.req.path === '/api/health' && ['GET', 'HEAD'].includes(c.req.method)
    c.set('user', external || healthProbe ? null : await security.readSession(c.req.raw))
    await next()
  })
}

/** 全量注册只负责路由顺序，具体数据库/存储/队列由宿主真实工厂提供。 */
export function createApp<E extends HttpAppContext>({ routers: r, security, health }: ApplicationDependencies<E>) {
  const app = new Hono<E>()
  installHttpSecurity(app, security)
  app.get('/api/health', async c => {
    const readiness = health ? await health(c) : { ok: true }
    c.header('Cache-Control', 'no-store')
    return c.json({ ...readiness, time: nowIso() }, readiness.ok ? 200 : 503)
  })
  app.route('/', r.diagnostics)
  app.route('/', r.session)
  app.route('/api/auth', r.auth)
  app.route('/', r.generationCreate)
  app.route('/', r.generations)
  app.route('/', r.credits)
  app.route('/', r.checkout)
  app.route('/', r.subscriptions)
  app.route('/', r.orders)
  app.route('/', r.mockPayments)
  app.route('/api/webhooks', r.webhooks)
  app.route('/', r.contact)
  app.route('/', r.account)
  app.route('/api/dev', r.devMaintenance)
  app.route('/api/admin', r.admin)
  app.route('/', r.seo)
  app.all('/api/*', () => { throw new ApiError(404, 'not_found') })
  app.route('/', r.media)
  return app
}
