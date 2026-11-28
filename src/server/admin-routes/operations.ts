import type { HttpAppContext } from '../http-context'
import { resolveHttpDependencies, type HttpDependencies } from '../http-dependencies'
import { Hono, type Context } from 'hono'
import type { AdminOperationsStore, AdminMessageStateStore } from '../admin-operations-store'

import { pageParams, readJson, requireAdmin } from '../http'

import { ApiError, createId, nowIso } from '../util'

/** 完整原生读写能力整组注入，禁止缺能力时回退另一数据库。 */
export interface AdminOperationsDependencies {
  read: AdminOperationsStore
  state: AdminMessageStateStore
}
/** 每条路由独立鉴权；默认Workers仅在管理员认证后按请求装配。 */
export function createAdminOperationsRoutes<E extends HttpAppContext = HttpAppContext>(dependencies: HttpDependencies<AdminOperationsDependencies, E>) {
  const routes = new Hono<E>()
  // 显式原生能力必须先返回，禁止求值默认Env绑定后才决定是否使用它。
  const capabilities = (c: Context<E>): AdminOperationsDependencies => resolveHttpDependencies(dependencies, c)
  routes.get('/messages', async c => {
    requireAdmin(c)
    return c.json({ messages: await capabilities(c).read.listMessages({ ...pageParams(c), status: c.req.query('status') ?? 'open' }) })
  })
  routes.get('/payment-events', async c => {
    requireAdmin(c)
    return c.json({ events: await capabilities(c).read.listPaymentEvents({ ...pageParams(c), status: c.req.query('status') }) })
  })
  routes.get('/audit', async c => {
    requireAdmin(c)
    return c.json({ entries: await capabilities(c).read.listAudit(pageParams(c)) })
  })
  routes.post('/messages/:id/status', async c => {
    const admin = requireAdmin(c)
    const { status } = await readJson<{ status: 'open' | 'closed' }>(c)
    if (status !== 'open' && status !== 'closed') throw new ApiError(400, 'invalid_status')
    // 身份、时间和审计ID只从可信入口取得，状态及审计由同一原生事务提交。
    await capabilities(c).state.setStatus({ adminUserId: admin.id, messageId: c.req.param('id'), status, now: nowIso(), auditId: createId('aud') })
    return c.json({ ok: true })
  })
  return routes
}
