import type { HttpAppContext } from './http-context'
import { resolveHttpDependencies, type HttpDependencies } from './http-dependencies'
// 后台经营报表：共用来源合并与窗口政策，原生存储只返回数据库事实。
import { Hono } from 'hono'

import type { AdminReportQueryStore, AdminOrderExportQueryStore, AdminOrderExportRow } from './admin-report-query-store'

import { requireAdmin } from './http'

/** 保留原parseInt与上下界，所有窗口由同一次读取当前时间得到。 */
function sinceFor(daysParam: string | undefined) {
  const days = Math.min(365, Math.max(1, Number.parseInt(daysParam ?? '30', 10) || 30))
  const since = new Date(Date.now() - days * 86400_000)
  return { days, since: since.toISOString(), sinceDay: since.toISOString().slice(0, 10) }
}

/** 每次请求先鉴权，完整原生store不依赖Env；默认Workers在请求内装配D1。 */
export function createAdminReportQueryRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<{ store: AdminReportQueryStore }, E>) {
  const routes = new Hono<E>()
  routes.get('/reports', async (c) => {
    requireAdmin(c)
    const { days, since, sinceDay } = sinceFor(c.req.query('days'))
    const store = resolveHttpDependencies(provided, c).store
    const { daily, bySource, byCountry, byProvider, byPackage, visits, visitsBySource, signupsBySource, funnel, refunds } = await store.readReport(since, sinceDay)

    // 按来源的转化表：访问（会话）→ 注册（首次触达）→ 付费订单（最近触达）
    const paidBySource = new Map<string, { orders: number; cents: Record<string, number> }>()
    for (const row of bySource) {
      const entry = paidBySource.get(row.key) ?? { orders: 0, cents: {} }
      entry.orders += row.orders
      entry.cents[row.currency] = (entry.cents[row.currency] ?? 0) + row.cents
      paidBySource.set(row.key, entry)
    }
    const sources = new Map<string, { key: string; visits: number; signups: number; orders: number; cents: Record<string, number> }>()
    const sourceRow = (key: string) => {
      let row = sources.get(key)
      if (!row) sources.set(key, (row = { key, visits: 0, signups: 0, orders: 0, cents: {} }))
      return row
    }
    for (const row of visitsBySource) sourceRow(row.key).visits = row.n
    for (const row of signupsBySource) sourceRow(row.key).signups = row.n
    for (const [key, value] of paidBySource) Object.assign(sourceRow(key), { orders: value.orders, cents: value.cents })

    return c.json({
      days, since, funnel: { visits, ...funnel }, daily,
      sources: [...sources.values()].sort((a, b) => b.orders - a.orders || b.signups - a.signups || b.visits - a.visits),
      byCountry, byProvider, byPackage, refunds,
    })
  })
  return routes
}

/** 独立CSV入口先鉴权，原生store只读事实，共用csvCell统一处理公式注入。 */
export function createAdminOrderExportRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<{ store: AdminOrderExportQueryStore }, E>) {
  const routes = new Hono<E>()
  routes.get('/orders.csv', async (c) => {
    requireAdmin(c)
    const { since } = sinceFor(c.req.query('days'))
    const store = resolveHttpDependencies(provided, c).store
    const rows = await store.listOrders(since)
    const columns = rows[0] ? Object.keys(rows[0]) as Array<keyof AdminOrderExportRow> : ['id' as const]
    const csv = [columns.join(','), ...rows.map((row) => columns.map((col) => csvCell(row[col])).join(','))].join('\r\n')
    return c.body(`\uFEFF${csv}\r\n`, 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="orders-${new Date().toISOString().slice(0, 10)}.csv"`,
    })
  })
  return routes
}

/** 显式native组合必须同时提供报表和导出能力，避免局部能力静默回退D1。 */
export function createAdminReportRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<{ reports: AdminReportQueryStore; orders: AdminOrderExportQueryStore }, E>) {
  const routes = new Hono<E>()
  routes.route('/', createAdminReportQueryRoutes<E>(c => ({ store: resolveHttpDependencies(provided, c).reports })))
  routes.route('/', createAdminOrderExportRoutes<E>(c => ({ store: resolveHttpDependencies(provided, c).orders })))
  return routes
}

/** 默认Workers沿既有入口装配两组原生D1能力。 */

export function csvCell(value: unknown) {
  if (value === null || value === undefined) return ''
  let text = String(value)
  // 防 CSV 公式注入（Excel 会执行 = + - @ 开头的单元格）；数字列（含负数）原样输出
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}
