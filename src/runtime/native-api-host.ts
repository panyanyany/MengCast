import { resolve } from 'node:path'
import { loadBuiltShareRenderer } from './built-share'
import { createBackendAssetHandler } from './backend-assets'
import { createShareRenderer } from '../server/share-renderer'
import { loadShare } from '../server/shares'
import { createPostgresGenerationAccessStore } from '../server/platform/database/generation-access-store'
import type { NativeConfiguration } from './native-config'
import { openNativeResources } from './native-resources'
import { openNativeHttp } from './native-http'
import { createNativeRequestMetadata } from './native-request-metadata'
import { createNativeApplication } from '../server/platform/native-application'
import type { PostgresDumpConnection } from '../server/platform/postgres-dump'

/** 实际API监听、可选编译分享和资源拥有者；信号由共用进程入口负责。 */
export async function openNativeApiHost(configuration: Readonly<NativeConfiguration>, input: {
  signal?: AbortSignal
  dump: { connection: PostgresDumpConnection; schema: string }
  dynamicDirectory?: string
  trustedProxyAddresses?: readonly string[]
  closeTimeoutMs?: number
  onHttpError(error: unknown): void
}) {
  if (configuration.listen.host !== '127.0.0.1' && configuration.listen.host !== '::1') {
    throw new Error('Native API requires loopback listener')
  }
  const metadata = createNativeRequestMetadata(input.trustedProxyAddresses ?? [])
  let resources: Awaited<ReturnType<typeof openNativeResources>> | undefined
  let http: Awaited<ReturnType<typeof openNativeHttp>> | undefined
  let closing: Promise<void> | undefined, starting = true
  const state: { firstFatal?: { error: unknown } } = {}
  let resolveFatal!: (result: { error: unknown; cleanupError?: unknown }) => void
  let markDraining!: () => void
  const draining = new Promise<void>(resolve => { markDraining = resolve })
  const fatal = new Promise<{ error: unknown; cleanupError?: unknown }>(resolve => { resolveFatal = resolve })
  // 先停止新HTTP并排空在途请求；即使排空失败也等连接清理，保留所有关闭错误。
  const close = () => {
    if (!closing) closing = (async () => {
      markDraining()
      const errors: unknown[] = []
      try { await http?.close() } catch (error) { errors.push(error) }
      const results = await Promise.allSettled([Promise.resolve().then(() => resources?.close())])
      for (const result of results) if (result.status === 'rejected') errors.push(result.reason)
      if (errors.length === 1) throw errors[0]
      if (errors.length) throw new AggregateError(errors,'Native API close failed')
    })()
    return closing
  }
  // 通过函数重读异步回调状态，避免跨await保留已失效的类型收窄。
  const assertHealthy = () => { if (state.firstFatal) throw state.firstFatal.error }
  const onPoolError = (error: unknown) => {
    if (state.firstFatal) return
    state.firstFatal = { error }
    // 启动期等所有探针完成后由catch清理；运行期立即停止监听并排空。
    if (!starting) void close().then(() => resolveFatal({ error }),cleanupError => resolveFatal({ error,cleanupError }))
  }
  try {
    input.signal?.throwIfAborted()
    resources = await openNativeResources(configuration,{ onPoolError, signal: input.signal })
    assertHealthy()
    const native = createNativeApplication(resources,configuration,{ trustedMetadata: metadata.read,dump: input.dump })
    // 显式产物目录在监听前加载；坏部署不能等首个分享请求才静默降成404。
    const share = input.dynamicDirectory === undefined ? null : createShareRenderer(await loadBuiltShareRenderer(input.dynamicDirectory,
      id => loadShare({ store: createPostgresGenerationAccessStore(resources!.pool) }, id)))
    const assets = input.dynamicDirectory === undefined ? null : await createBackendAssetHandler(resolve(input.dynamicDirectory, 'client'))
    http = await openNativeHttp({ host: configuration.listen.host,port: configuration.listen.port,
      metadata,closeTimeoutMs: input.closeTimeoutMs,handle: async request => await assets?.(request) ?? await share?.(request) ?? native.app.fetch(request),onError: input.onHttpError })
    assertHealthy()
    input.signal?.throwIfAborted()
    starting = false
    return { port: http.port,close,fatal,draining }
  } catch (error) {
    try { await close() } catch (cleanupError) {
      // 启动原错和stack不被次生清理覆盖；诊断只含错误，不输出私有配置。
      console.error('Native API startup cleanup failed',cleanupError)
    }
    throw error
  }
}
