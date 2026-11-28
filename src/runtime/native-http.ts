import { createServer } from 'node:http'
import { getRequestListener } from '@hono/node-server'
import { responseSecurityHeaders } from '../shared/security-policy'
import type { createNativeRequestMetadata } from './native-request-metadata'

/** 只拥有本监听；应用、连接和后台生命周期由上层宿主组合。 */
export async function openNativeHttp(options: {
  host: '127.0.0.1' | '::1'; port: number; closeTimeoutMs?: number
  metadata: ReturnType<typeof createNativeRequestMetadata>
  handle(request: Request): Promise<Response> | Response
  onError(error: unknown): void
}) {
  const timeout = options.closeTimeoutMs ?? 30_000
  if (!Number.isSafeInteger(options.port) || options.port < 0 || options.port > 65535
    || !Number.isSafeInteger(timeout) || timeout < 1) throw new Error('Invalid native HTTP options')
  const listener = getRequestListener(async (request, bindings) => {
    options.metadata.capture(request, bindings.incoming.socket.remoteAddress ?? null)
    const response = await options.handle(request)
    // 在真实HTTP出口覆盖所有路由；特殊升级响应不重建，业务策略保持原值。
    if (response.status === 101) return response
    return new Response(response.body, { status: response.status, statusText: response.statusText,
      headers: responseSecurityHeaders(response.headers) })
  }, { overrideGlobalObjects: false, errorHandler(error) {
    options.onError(error)
    return new Response(null, { status: 500, headers: responseSecurityHeaders({ 'Cache-Control': 'no-store' }) })
  } })
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }, listener)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, options.host, () => { server.off('error', reject); resolve() })
  })
  server.on('error', options.onError)
  const bound = server.address()
  if (!bound || typeof bound === 'string') { server.close(); throw new Error('Missing native HTTP address') }
  let closing: Promise<void> | undefined
  return { port: bound.port,
    close() {
      if (!closing) closing = new Promise<void>((resolve, reject) => {
        // 先停止新连接并等待在途响应；超时必须明确失败，不能将强断声称优雅完成。
        const timer = setTimeout(() => {
          server.closeAllConnections(); reject(new Error('Native HTTP drain timed out'))
        }, timeout)
        timer.unref()
        server.close(error => { clearTimeout(timer); if (error) reject(error); else resolve() })
        server.closeIdleConnections()
      })
      return closing
    },
  }
}
