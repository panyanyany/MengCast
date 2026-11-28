import type { HttpAppContext } from '../http-context'
import { resolveHttpDependencies, type HttpDependencies } from '../http-dependencies'
import { Hono } from 'hono'
import { classifyTouch, deviceFromUserAgent, sanitizeTouch } from '../attribution'
import { CLIENT_ERROR_PATH, summarizeClientError } from '../client-error'
import { CSP_REPORT_PATH, summarizeCspReports } from '../csp'

import { ApiError, nowIso } from '../util'
import type { VisitStatsStore } from '../visit-stats-store'

/** 访问存储与限流为完整具体能力；报告超限允许受控丢弃。 */
export interface DiagnosticsRouteDependencies {
  trustedMetadata(request: Request): { clientIp: string; country: string | null }
  store: VisitStatsStore
  limit(key: string): Promise<boolean>
}

/** 默认Workers逐请求装配原生能力，缺少必需限流器立即报告配置故障。 */

/** 公共安全边界由宿主执行；受控丢弃仅处理限流拒绝和无效报告，不吞依赖异常。 */
export function createDiagnosticsRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<DiagnosticsRouteDependencies, E>) {
  const routes = new Hono<E>()
  // CSP只写脱敏日志，不落库；超过16KiB或拒绝时静默丢弃。
  routes.post(CSP_REPORT_PATH, async (c) => {
    const deps = resolveHttpDependencies(provided, c)
    const allowed = await deps.limit(`csp:${deps.trustedMetadata(c.req.raw).clientIp}`)
    const size = Number(c.req.header('content-length'))
    if (allowed && size > 0 && size <= 16_384) {
      for (const line of summarizeCspReports(await c.req.text())) console.warn('[csp]', line)
    }
    return c.body(null, 204)
  })

  // 前端错误同样只写脱敏日志；8KiB上限和无效格式丢弃保持既有政策。
  routes.post(CLIENT_ERROR_PATH, async (c) => {
    const deps = resolveHttpDependencies(provided, c)
    const allowed = await deps.limit(`client-error:${deps.trustedMetadata(c.req.raw).clientIp}`)
    const size = Number(c.req.header('content-length'))
    if (allowed && size > 0 && size <= 8_192) {
      const line = summarizeClientError(await c.req.text())
      if (line) console.error('[client-error]', line)
    }
    return c.body(null, 204)
  })

  // 浏览器会话去重归客户端；bot在装配和限流之前返回，坏JSON沿原direct归因。
  routes.post('/api/t/visit', async (c) => {
    const device = deviceFromUserAgent(c.req.header('user-agent'))
    if (device === 'bot') return c.body(null, 204)
    const deps = resolveHttpDependencies(provided, c)
    const metadata = deps.trustedMetadata(c.req.raw)
    if (!await deps.limit(`visit:${metadata.clientIp}`)) throw new ApiError(429, 'rate_limited')
    const body = await c.req.json<{ touch?: unknown }>().catch(() => ({ touch: undefined }))
    const { source, medium } = classifyTouch(sanitizeTouch(body.touch), new URL(c.req.url).hostname)
    const country = metadata.country
    await deps.store.increment({ day: nowIso().slice(0, 10), source, medium,
      country: country && country !== 'XX' ? country : 'unknown', device })
    return c.body(null, 204)
  })
  return routes
}

