import type { HttpAppContext } from '../http-context'
import { resolveHttpDependencies, type HttpDependencies } from '../http-dependencies'
import type { AdminAuditStore } from '../admin-audit-store'

import type { EmailDependencies } from '../email'
import { Hono } from 'hono'
import type { AdminEmailQueryStore } from '../admin-email-query-store'

import { retryEmail } from '../email'
import { pageParams, requireAdmin } from '../http'

import { ApiError, createId, nowIso } from '../util'

/** 配置只暴露布尔摘要；原生读能力整组注入，不回退另一数据库。 */
export interface AdminEmailQueryDependencies {
  store: AdminEmailQueryStore
  emailConfigured(): boolean
}
/** 只读入口每请求先鉴权，默认Workers随后装配D1和配置摘要。 */
export function createAdminEmailQueryRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<AdminEmailQueryDependencies, E>) {
  const routes = new Hono<E>()
  routes.get('/emails', async c => {
    requireAdmin(c)
    const dependencies: AdminEmailQueryDependencies = resolveHttpDependencies(provided, c)
    const emails = await dependencies.store.list({ ...pageParams(c), status: c.req.query('status'), q: c.req.query('q') })
    return c.json({ emails, configured: dependencies.emailConfigured() })
  })
  return routes
}

/** 动作必须提供完整邮件服务和独立动作审计，不能借用只读依赖回退D1。 */
export interface AdminEmailActionDependencies { email: EmailDependencies; audit: AdminAuditStore }
/** 管理员先于配置与能力；投递后独立审计失败不能回滚已发生的外部发送。 */
export function createAdminEmailActionRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<AdminEmailActionDependencies, E>) {
  const routes = new Hono<E>()
  routes.post('/emails/:id/retry', async c => {
    const admin = requireAdmin(c)
    const deps: AdminEmailActionDependencies = resolveHttpDependencies(provided, c)
    if (!deps.email.config()) throw new ApiError(409, 'email_not_configured')
    const id = c.req.param('id'), status = await retryEmail(deps.email, id)
    if (!status) throw new ApiError(409, 'email_not_retryable')
    await deps.audit.append({ auditId: createId('aud'), adminUserId: admin.id, action: 'email.retry', targetType: 'email', targetId: id, detail: { status }, now: nowIso() })
    return c.json({ ok: true, status })
  })
  return routes
}

/** 完整原生组合显式要求读写两组能力；只读工厂仍独立。 */
export function createAdminEmailRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<{ query: AdminEmailQueryDependencies; actions: AdminEmailActionDependencies }, E>) {
  return new Hono<E>().route('/', createAdminEmailQueryRoutes<E>(c => resolveHttpDependencies(provided, c).query)).route('/', createAdminEmailActionRoutes<E>(c => resolveHttpDependencies(provided, c).actions))
}

/** 默认Workers按请求装配完整读写能力，原生只读工厂仍不包含动作。 */
