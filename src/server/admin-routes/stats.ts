import type { HttpAppContext } from '../http-context'
import { resolveHttpDependencies, type HttpDependencies } from '../http-dependencies'
import { Hono } from 'hono'
import type { AdminStatsStore } from '../admin-stats-store'
import type { RuntimeSettings } from '../settings-schema'

import { configIssues } from '../runtime-config'
import { requireAdmin } from '../http'

/** 原生统计与设置及配置摘要整组注入，不允许缺能力时跨平台回退。 */
export interface AdminStatsDependencies {
  store: AdminStatsStore
  readSettings(): Promise<RuntimeSettings>
  configSummary(paymentProvider: RuntimeSettings['paymentProvider']): ReturnType<typeof configIssues>
}
/** 每次请求先验证管理员；默认Workers能力仅在认证后按当前环境装配。 */
export function createAdminStatsRoutes<E extends HttpAppContext = HttpAppContext>(dependencies: HttpDependencies<AdminStatsDependencies, E>) {
  const routes = new Hono<E>()
  routes.get('/stats', async c => {
    requireAdmin(c)
    const capabilities: AdminStatsDependencies = resolveHttpDependencies(dependencies, c)
    // 三个边界来自同一时刻，设置每次读取权威revision，不复用旧默认值。
    const timestamp = Date.now()
    const stats = await capabilities.store.readStats({ now: new Date(timestamp).toISOString(),
      since7d: new Date(timestamp - 7 * 86400_000).toISOString(), since30d: new Date(timestamp - 30 * 86400_000).toISOString() })
    const settings = await capabilities.readSettings()
    return c.json({ ...stats, config: capabilities.configSummary(settings.paymentProvider) })
  })
  return routes
}
