import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { cp, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createTestHarness } from 'wrangler'
import { defaultStyle, site } from '../../src/config/site'
import { openNativeHttp } from '../../src/runtime/native-http'
import { createNativeRequestMetadata } from '../../src/runtime/native-request-metadata'
import { createNativeBrowserControlHandler, NATIVE_BROWSER_RESEND_KEY, openNativeBrowserMailFixture, reserveNativeBrowserPort } from './native-full-support'

/** 真workerd绑定及fresh产物；固定端口桥只传原始请求，不模拟任何业务结果。 */
export async function openStaticWorkersFixture(options: { google?: boolean; signal?: AbortSignal; full?: { sitePort: number; apiPort: number } } = {}) {
  if (options.full && (options.full.sitePort === options.full.apiPort || Object.values(options.full)
    .some(port => !Number.isSafeInteger(port) || port < 1024 || port > 65535))) throw new Error('Invalid Workers browser ports')
  options.signal?.throwIfAborted()
  const ports: Awaited<ReturnType<typeof reserveNativeBrowserPort>>[] = []
  let backend: ReturnType<typeof createTestHarness> | undefined, frontend: ReturnType<typeof createTestHarness> | undefined
  let api: Awaited<ReturnType<typeof openNativeHttp>> | undefined, website: Awaited<ReturnType<typeof openNativeHttp>> | undefined
  let mail: Awaited<ReturnType<typeof openNativeBrowserMailFixture>> | undefined
  const originalFetch = globalThis.fetch, errors: unknown[] = []
  let closing: Promise<void> | undefined
  /** 先排空双端口，再关真实Workers及出站协议夹具，所有错误都保留。 */
  function close() {
    return closing ??= (async () => {
      const listeners = await Promise.allSettled([website?.close(), api?.close(), ...ports.map(port => port.close())])
      const workers = await Promise.allSettled([frontend?.close(), backend?.close()])
      const external = await Promise.allSettled([mail?.close()])
      if (mail) globalThis.fetch = originalFetch
      const failures = [...listeners, ...workers, ...external].filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Workers browser fixture close failed')
    })()
  }
  try {
    ports.push(await reserveNativeBrowserPort(options.full?.sitePort))
    ports.push(await reserveNativeBrowserPort(options.full?.apiPort))
    const siteOrigin = `http://127.0.0.1:${ports[0]!.port}`, apiOrigin = `http://127.0.0.1:${ports[1]!.port}`
    const source = { ...process.env, DEPLOY_TARGET: 'workers', SITE_URL: siteOrigin, API_URL: apiOrigin }
    for (const config of ['vite.static.config.ts', 'vite.share.config.ts', 'vite.workers.config.ts']) {
      options.signal?.throwIfAborted()
      // 直接启动Vite进程，使启动期SIGTERM能取消构建而不遗留pnpm子进程。
      await promisify(execFile)(process.execPath, [resolve('node_modules/vite/bin/vite.js'), 'build', '--config', config], {
        env: source, signal: options.signal, timeout: 120_000, maxBuffer: 8 * 1024 * 1024,
      })
    }
    options.signal?.throwIfAborted()
    const root = resolve('dist/workers/server'), base = await mkdtemp(resolve('.tmp/static-frontend-vps-api/browser-workers-'))
    await cp(root, resolve(base, 'built'), { recursive: true })
    const config = JSON.parse(await readFile(resolve(root, 'wrangler.json'), 'utf8'))
    config.main = resolve(base, 'built/index.js'); config.assets.directory = resolve(root, config.assets.directory)
    for (const database of config.d1_databases) database.migrations_dir = resolve(root, database.migrations_dir)
    for (const limiter of config.ratelimits ?? []) limiter.simple = { limit: 1000, period: 60 }
    await writeFile(resolve(base, 'backend.json'), JSON.stringify(config))
    const keys = (await readFile('.env.example', 'utf8')).split('\n').flatMap(line => line.match(/^([A-Z][A-Z0-9_]*)=/)?.[1] ?? [])
    const secrets = { ...Object.fromEntries(keys.map(key => [key, ''])), SESSION_SECRET: randomUUID() + randomUUID(),
      RESEND_API_KEY: NATIVE_BROWSER_RESEND_KEY, GOOGLE_CLIENT_SECRET: options.google ? 'isolated-browser-secret' : '' }
    mail = await openNativeBrowserMailFixture(originalFetch)
    // Wrangler TestHarness的outboundService使用Node globalThis.fetch；真实Resend请求到本机协议端点。
    globalThis.fetch = mail.transport
    backend = createTestHarness({ workers: [{ configPath: resolve(base, 'backend.json'), secrets, vars: {
      SITE_URL: siteOrigin, API_URL: apiOrigin, APP_ENV: 'development', DEPLOY_TARGET: 'workers',
      ADMIN_EMAILS: options.full ? 'admin@example.com' : 'native-admin@example.test', EMAIL_FROM: 'noreply@example.com',
      GOOGLE_CLIENT_ID: options.google ? 'isolated-browser-client' : '', TURNSTILE_SITE_KEY: '', UMAMI_ORIGIN: '',
      PAYMENT_PROVIDER: 'mock', VIDEO_PROVIDER: 'mock', MODERATION_PROVIDER: 'mock',
    } }] })
    await backend.listen(); options.signal?.throwIfAborted()
    const worker = backend.getWorker<Env>(), env = await worker.getEnv()
    for (const [key, value] of Object.entries(secrets)) if (Reflect.get(env, key) !== value) throw new Error(`Workers browser secret isolation failed: ${key}`)
    await worker.applyD1Migrations('DB')
    for (const entry of await readdir('seed/templates', { withFileTypes: true })) {
      const contentType = ({ '.mp4': 'video/mp4', '.jpg': 'image/jpeg' } as Record<string, string>)[extname(entry.name)]
      if (entry.isFile() && contentType) await env.MEDIA.put(`templates/${entry.name}`, await readFile(resolve('seed/templates', entry.name)), { httpMetadata: { contentType } })
    }
    await writeFile(resolve(base, 'frontend.json'), JSON.stringify({ name: 'isolated-browser-static-frontend',
      main: resolve('src/frontend-worker.ts'), compatibility_date: '2026-06-19', compatibility_flags: ['nodejs_compat'],
      assets: { directory: resolve('dist/frontend/client'), binding: 'ASSETS', run_worker_first: true },
      vars: { SITE_URL: siteOrigin, API_URL: apiOrigin, APP_ENV: 'development' },
    }))
    frontend = createTestHarness({ workers: [{ configPath: resolve(base, 'frontend.json') }] })
    await frontend.listen(); options.signal?.throwIfAborted()
    await Promise.all(ports.map(port => port.close()))
    /** 显式跨Miniflare与宿主Request/Response类型边界，原地址及所有Cookie不变。 */
    const dispatch = (target: Pick<ReturnType<typeof createTestHarness>, 'fetch'>) => async (request: Request) => {
      const response = await target.fetch(request.url, { method: request.method, headers: Array.from(request.headers),
        body: request.body === null ? null : await request.arrayBuffer(), redirect: 'manual' })
      const headers = new Headers()
      for (const [name, value] of response.headers) if (name.toLowerCase() !== 'set-cookie') headers.append(name, value)
      for (const cookie of response.headers.getSetCookie()) headers.append('set-cookie', cookie)
      // Node与Cloudflare流类型不同；按块透传并把取消传回真实上游，不整段缓存视频。
      const reader = response.body?.getReader()
      const body = reader ? new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const result = await reader.read()
            if (result.done) { controller.close(); reader.releaseLock() }
            else controller.enqueue(new Uint8Array(result.value))
          } catch (error) { controller.error(error); reader.releaseLock() }
        },
        async cancel(reason) { try { await reader.cancel(reason) } finally { reader.releaseLock() } },
      }) : null
      return new Response(body, { status: response.status, headers })
    }
    // TestHarness内部强制随机端口；桥保留原URL/Origin/Cookie，让业务看到实际公开双来源。
    api = await openNativeHttp({ host: '127.0.0.1', port: ports[1]!.port, metadata: createNativeRequestMetadata(),
      handle: dispatch(worker), onError: error => errors.push(error) })
    const application = dispatch(frontend.getWorker())
    website = await openNativeHttp({ host: '127.0.0.1', port: ports[0]!.port, metadata: createNativeRequestMetadata(),
      handle: options.full ? createNativeBrowserControlHandler(application, apiOrigin) : application, onError: error => errors.push(error) })
    for (const duration of site.durations) {
      const response = await fetch(`${apiOrigin}/media/templates/${defaultStyle.sources[duration.id]}`, { method: 'HEAD', signal: options.signal })
      if (response.status !== 200 || response.headers.get('content-type') !== 'video/mp4' || Number(response.headers.get('content-length')) < 1)
        throw new Error('Workers browser template media unavailable')
    }
    options.signal?.throwIfAborted()
    return { siteOrigin, apiOrigin, env, errors, mailAccepted: () => mail?.accepted() ?? 0, close }
  } catch (error) {
    try { await close() } catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Workers browser startup cleanup failed', { cause: cleanupError }) }
    throw error
  }
}
