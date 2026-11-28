import type { HttpAppContext } from '../http-context'
import { resolveHttpDependencies, type HttpDependencies } from '../http-dependencies'
import type { ContactMessageStore, ContactMessageInsert } from '../contact-message-store'

import { Hono } from 'hono'
import { isLocale } from '#/config/site'
import { readJson } from '../http'

import { createTakedown, parseTakedown, type TakedownInput, type TakedownCreateDependencies } from '../takedown'

import { ApiError, createId, nowIso } from '../util'

/** 表单接完整具体能力；通知在持久化之后执行，不混入数据库事务。 */
export interface ContactMessageRouteDependencies {
  store: ContactMessageStore
  trustedMetadata(request: Request): { clientIp: string | null }
  limit(key: string): Promise<void>
  verifyTurnstile(token: string | undefined, ip: string | undefined): Promise<void>
  notify(message: Pick<ContactMessageInsert, 'id' | 'email' | 'topic' | 'message'>): Promise<void>
}

/** 默认Workers逐请求装配原限流、验证码与安全通知政策。 */

/** 宿主处理公共会话/CSRF；字段校验必须先于消耗单次验证码。 */
export function createContactMessageRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<ContactMessageRouteDependencies, E>) {
  const routes = new Hono<E>()
  routes.post('/api/contact', async (c) => {
    const deps = resolveHttpDependencies(provided, c)
    // 原生宿主只信任连接层元数据；明确缺失时不回退浏览器请求头。
    const ip = deps.trustedMetadata(c.req.raw).clientIp ?? undefined
    await deps.limit(`contact:${ip ?? 'local'}`)
    const body = await readJson<{ email: string; topic: string; message: string; turnstileToken: string }>(c)
    const user = c.get('user')
    const email = (body.email ?? user?.email ?? '').trim()
    const message = (body.message ?? '').trim()
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ApiError(400, 'invalid_email')
    if (message.length < 10 || message.length > 5000) throw new ApiError(400, 'invalid_message')
    const topic = ['general', 'billing', 'bug', 'partnership'].includes(body.topic ?? '') ? body.topic! : 'general'
    // 先校验字段再消耗 Turnstile token（token 单次有效）
    await deps.verifyTurnstile(body.turnstileToken, ip)
    const id = createId('msg')
    await deps.store.insert({ id, userId: user?.id ?? null, email, topic, message, createdAt: nowIso() })
    // 通知故障不能声称已提交的留言回滚；默认通知沿用其自身安全策略。
    await deps.notify({ id, email, topic, message })
    return c.json({ ok: true }, 201)
  })
  return routes
}

/** 举报路由必须接完整创建、限流与单次验证码能力。 */
export interface TakedownRouteDependencies {
  create: TakedownCreateDependencies
  trustedMetadata(request: Request): { clientIp: string | null }
  limit(key: string): Promise<void>
  verifyTurnstile(token: string | undefined, ip: string | undefined): Promise<void>
}

/** 默认Workers逐请求装配真实举报存储、通知、验证码和限流。 */

/** 先校验举报字段再消费单次验证码；宿主负责公共会话与CSRF。 */
export function createTakedownRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<TakedownRouteDependencies, E>) {
  const routes = new Hono<E>()
  // 内容举报 / 下架申请：无需登录；管理员在 /admin/takedowns 按 due_at 处理
  routes.post('/api/takedowns', async (c) => {
    const deps = resolveHttpDependencies(provided, c)
    // 原生宿主只信任连接层元数据；明确缺失时不回退浏览器请求头。
    const ip = deps.trustedMetadata(c.req.raw).clientIp ?? undefined
    await deps.limit(`takedown:${ip ?? 'local'}`)
    const body = await readJson<TakedownInput & { turnstileToken: string; locale: string }>(c)
    const input = parseTakedown(body)
    await deps.verifyTurnstile(body.turnstileToken, ip)
    const locale = isLocale(body.locale) ? body.locale : null
    return c.json({ report: await createTakedown(deps.create, input, c.get('user'), locale) }, 201)
  })
  return routes
}

/** 默认应用同时挂载联系和举报；独立原生factory不隐式挂载另一表单。 */

