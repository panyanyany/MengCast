import type { HttpAppContext } from '../http-context'
import { resolveHttpDependencies, type HttpDependencies } from '../http-dependencies'
import { Hono, type Context } from 'hono'
import type { DevMaintenanceDependencies, DevMaintenancePolicy } from '../dev-maintenance-dependencies'

import { isLocalDevAccess, readJson, requireUser } from '../http'

import { ApiError } from '../util'

/** 原生入口必须同时提供完整动作与可信本机策略。 */
export function createDevMaintenanceRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<DevMaintenanceDependencies, E>, policy: HttpDependencies<DevMaintenancePolicy, E>) {
  const routes = new Hono<E>()
  const guard = (c: Context<E>) => {
    const localPolicy = resolveHttpDependencies(policy, c)
    const allowed = isLocalDevAccess(c.req, { production: localPolicy.production, clientIp: localPolicy.trustedClientIp(c.req.raw) })
    if (!allowed) throw new ApiError(404, 'not_found')
  }
  // 本地 e2e：按“days 天后”给当前用户的年付订阅补发到期的月份（Cron 里同样的补发逻辑）
  routes.post('/subscription-grants', async (c) => {
    guard(c)
    const deps = resolveHttpDependencies(provided, c)
    const user = requireUser(c)
    const { days } = await readJson<{ days: number }>(c)
    if (typeof days !== 'number' || !Number.isFinite(days) || days < 0) throw new ApiError(400, 'invalid_days')
    const result = await deps.grantSubscriptions({ now: Date.now() + days * 86400_000, userId: user.id })
    const credits = (await deps.billing.balance(user.id)) ?? 0
    return c.json({ ...result, credits })
  })

  // 本地 e2e：把当前用户的数据按“days 天后”执行一次保留期清理
  routes.post('/sweep', async (c) => {
    guard(c)
    const deps = resolveHttpDependencies(provided, c)
    const user = requireUser(c)
    const { days } = await readJson<{ days: number }>(c)
    if (typeof days !== 'number' || !Number.isFinite(days) || days < 0) throw new ApiError(400, 'invalid_days')
    return c.json(await deps.sweepMedia({ now: Date.now() + days * 86400_000, userId: user.id }))
  })

  // 本地 e2e：按“days 天后”作废当前用户到期的积分批次（Cron 里同样的作废逻辑）
  routes.post('/expire-credits', async (c) => {
    guard(c)
    const deps = resolveHttpDependencies(provided, c)
    const user = requireUser(c)
    const { days } = await readJson<{ days: number }>(c)
    if (typeof days !== 'number' || !Number.isFinite(days) || days < 0) throw new ApiError(400, 'invalid_days')
    await deps.expireCredits(user.id, new Date(Date.now() + days * 86400_000).toISOString())
    const credits = (await deps.billing.balance(user.id)) ?? 0
    return c.json({ credits })
  })

  // 本地 e2e：查看发件箱。本地 send_email binding 只模拟发送（不会真的发出），以发件箱记录为准
  routes.get('/emails', async (c) => {
    guard(c)
    const deps = resolveHttpDependencies(provided, c)
    const to = c.req.query('to')?.trim().toLowerCase() || null
    const ref = c.req.query('ref')?.trim() || null
    if (!to && !ref) throw new ApiError(400, 'filter_required')
    const rows = await deps.emails.list({ to, ref })
    return c.json({ emails: rows.map((row) => ({ ...row, params: JSON.parse(row.params) as unknown })) })
  })

  // 本地 e2e：按“hours 小时后”对指定举报跑一次超时提醒
  routes.post('/takedown-reminders', async (c) => {
    guard(c)
    const deps = resolveHttpDependencies(provided, c)
    const { takedownId, hours } = await readJson<{ takedownId: string; hours: number }>(c)
    if (!takedownId || typeof hours !== 'number' || !Number.isFinite(hours)) throw new ApiError(400, 'invalid_request')
    return c.json(await deps.remindTakedown({ now: Date.now() + hours * 3600_000, takedownId }))
  })

  // 本地 e2e：模拟当前用户某个任务的队列消息进入死信队列（真实路径要重试 10 次、约 35 分钟）
  routes.post('/dead-letter', async (c) => {
    guard(c)
    const deps = resolveHttpDependencies(provided, c)
    const user = requireUser(c)
    const generationId = (await readJson<{ generationId: string }>(c)).generationId ?? ''
    return c.json({ failed: await deps.failOwnedGeneration(user.id, generationId) })
  })

  // 本地 e2e：让当前用户一个 hang 的 mock 任务出片，并同时跑 polls 次轮询（模拟 fal webhook 与定时轮询撞在一起）
  routes.post('/mock-finish', async (c) => {
    guard(c)
    const deps = resolveHttpDependencies(provided, c)
    const user = requireUser(c)
    const { generationId = '', polls = 1 } = await readJson<{ generationId?: string; polls?: number }>(c)
    if (!Number.isInteger(polls) || polls < 1 || polls > 5) throw new ApiError(400, 'invalid_polls')
    await deps.finishOwnedMock(user.id, generationId, polls)
    return c.json({ ok: true })
  })

  // 本地 e2e：按“minutes 分钟后”对当前用户的 pending 订单跑一次 Cron 对账
  routes.post('/reconcile-sweep', async (c) => {
    guard(c)
    const deps = resolveHttpDependencies(provided, c)
    const user = requireUser(c)
    const { minutes } = await readJson<{ minutes: number }>(c)
    if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes < 0) throw new ApiError(400, 'invalid_minutes')
    return c.json(await deps.reconcile({ now: Date.now() + minutes * 60_000, userId: user.id }))
  })

  // 本地 e2e：立即跑一次健康检查；since 把统计窗口起点固定到测试开始时刻
  routes.post('/health-check', async (c) => {
    guard(c)
    const deps = resolveHttpDependencies(provided, c)
    const { since } = await readJson<{ since?: string }>(c)
    if (since !== undefined && (typeof since !== 'string' || Number.isNaN(Date.parse(since)))) throw new ApiError(400, 'invalid_since')
    return c.json(await deps.health({ since }))
  })

  // 本地 e2e：立即导出一次 D1 备份（覆盖当天的），返回表数、行数和大小
  routes.post('/backup', async (c) => {
    guard(c)
    const deps = resolveHttpDependencies(provided, c)
    return c.json(await deps.backup())
  })
  return routes
}

// 默认Workers保留全部十路径，实际能力在本机门禁之后延迟装配。

