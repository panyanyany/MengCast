import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { migratePostgres } from '../../scripts/migrate-postgres.ts'
import { parseNativeConfiguration } from '../../src/runtime/native-config'
import { openNativeApiHost } from '../../src/runtime/native-api-host'
import { openNativeTaskHost } from '../../src/runtime/native-task-host'
import { seedNativeDevelopment } from '../../src/runtime/native-development-seed'
import { openNativeHttp } from '../../src/runtime/native-http'
import { createNativeRequestMetadata } from '../../src/runtime/native-request-metadata'
import { createWebsiteApplication } from '../../src/runtime/website-application'
import { createPostgresHarness } from '../integration/postgres-harness'
import { createAccountS3Fixture } from '../integration/native-account-s3-fixture'
import { backupConnection } from '../integration/postgres-restore-harness'
import { integrationTargets } from '../../vitest.integration.config'
import { defaultStyle, site } from '../../src/config/site'
import { reserveNativeBrowserPort, cleanupNativeBrowserRedis, createNativeBrowserControlHandler, NATIVE_BROWSER_RESEND_KEY, openNativeBrowserMailFixture } from './native-full-support'

/** fresh产物、独占原生数据及两个真实TCP监听；不伪造浏览器身份或成功API。 */
export async function openStaticNativeFixture(options: { google?: boolean; signal?: AbortSignal; full?: { sitePort: number; apiPort: number } } = {}) {
  if (options.full && (options.full.sitePort === options.full.apiPort ||
    Object.values(options.full).some(port => !Number.isSafeInteger(port) || port < 1024 || port > 65535))) throw new Error('Invalid native browser ports')
  options.signal?.throwIfAborted()
  const postgres = await createPostgresHarness()
  let s3: Awaited<ReturnType<typeof createAccountS3Fixture>> | undefined
  const ports: Awaited<ReturnType<typeof reserveNativeBrowserPort>>[] = []
  let api: Awaited<ReturnType<typeof openNativeApiHost>> | undefined
  let task: Awaited<ReturnType<typeof openNativeTaskHost>> | undefined
  let website: Awaited<ReturnType<typeof openNativeHttp>> | undefined
  let mail: Awaited<ReturnType<typeof openNativeBrowserMailFixture>> | undefined
  const originalFetch = globalThis.fetch, project = `browser-${randomUUID()}`
  let redisUrl: string | undefined
  const errors: unknown[] = []
  let closing: Promise<void> | undefined
  /** 先排空网站/API/任务，再销毁依赖；每组全部settle以保留清理错误。 */
  function close() {
    return closing ??= (async () => {
      const results = await Promise.allSettled([website?.close(), api?.close(), task?.close(), ...ports.map(port => port.close())])
      const resources = await Promise.allSettled([s3?.close(), postgres.close(), mail?.close(),
        redisUrl ? cleanupNativeBrowserRedis(redisUrl, project) : undefined])
      if (mail) globalThis.fetch = originalFetch
      const failures = [...results, ...resources].filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Static native fixture close failed')
    })()
  }
  try {
    options.signal?.throwIfAborted()
    s3 = await createAccountS3Fixture()
    ports.push(await reserveNativeBrowserPort(options.full?.sitePort))
    ports.push(await reserveNativeBrowserPort(options.full?.apiPort))
    const siteOrigin = `http://127.0.0.1:${ports[0]!.port}`, apiOrigin = `http://127.0.0.1:${ports[1]!.port}`
    const connection = await postgres.pool.connect()
    try { await migratePostgres(connection) } finally { connection.release() }
    options.signal?.throwIfAborted()
    const targets = integrationTargets(process.env), database = new URL(targets.databaseUrl)
    redisUrl = targets.redisUrl
    database.searchParams.set('options', `-c search_path=${postgres.schema}`)
    const source = { ...process.env, DEPLOY_TARGET: 'vps', APP_ENV: 'development', SITE_URL: siteOrigin, API_URL: apiOrigin,
      DATABASE_URL: database.href, REDIS_URL: targets.redisUrl, R2_ENDPOINT: s3.endpoint, R2_BUCKET_NAME: 'bucket',
      R2_ACCESS_KEY_ID: 'fixture', R2_SECRET_ACCESS_KEY: 'fixture', SESSION_SECRET: randomUUID() + randomUUID(),
      GOOGLE_CLIENT_ID: options.google ? 'isolated-browser-client' : '', GOOGLE_CLIENT_SECRET: options.google ? 'isolated-browser-secret' : '',
      PAYMENT_PROVIDER: 'mock', VIDEO_PROVIDER: 'mock', MODERATION_PROVIDER: options.full ? 'mock' : 'none',
      ADMIN_EMAILS: options.full ? 'admin@example.com' : 'native-admin@example.test',
      EMAIL_FROM: 'noreply@example.com', RESEND_API_KEY: options.full ? NATIVE_BROWSER_RESEND_KEY : '',
      PAYMENT_NOTIFY_WEBHOOK_URL: '', TURNSTILE_SITE_KEY: '', TURNSTILE_SECRET_KEY: '', UMAMI_ORIGIN: '' }
    for (const config of ['vite.static.config.ts', 'vite.share.config.ts']) {
      await promisify(execFile)(process.execPath, [resolve('node_modules/vite/bin/vite.js'), 'build', '--config', config], { env: source, signal: options.signal,
        timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })
    }
    options.signal?.throwIfAborted()
    const limit = { count: 1000, seconds: 60 }
    const configuration = parseNativeConfiguration(source, { project, listen: { host: '127.0.0.1', port: ports[1]!.port },
      limits: { auth: limit, upload: limit, generation: limit, diagnostics: limit } })
    if (options.full) {
      mail = await openNativeBrowserMailFixture(originalFetch)
      globalThis.fetch = mail.transport
      const seeded = await seedNativeDevelopment(configuration, postgres.schema)
      if (seeded.uploaded < 1) throw new Error('Native browser templates were not seeded')
    }
    options.signal?.throwIfAborted()
    await Promise.all(ports.map(port => port.close()))
    api = await openNativeApiHost(configuration, { dump: { connection: backupConnection(), schema: postgres.schema },
      dynamicDirectory: resolve('dist/dynamic-share'), onHttpError: error => errors.push(error) })
    if (options.full) {
      // 验证真实API/S3媒体合同，避免测试控制代理或默认Workers setup掩盖种子故障。
      for (const duration of site.durations) {
        const response = await fetch(`${apiOrigin}/media/templates/${defaultStyle.sources[duration.id]}`, { method: 'HEAD', signal: options.signal })
        if (response.status !== 200 || response.headers.get('content-type') !== 'video/mp4' || Number(response.headers.get('content-length')) < 1)
          throw new Error('Native browser template media unavailable')
      }
      task = await openNativeTaskHost(configuration, { dump: { connection: backupConnection(), schema: postgres.schema },
        maintenanceIntervalMs: 3_600_000, failureScanIntervalMs: 1000, onError: error => errors.push(error) })
      await task.maintenanceReady
    }
    options.signal?.throwIfAborted()
    const application = await createWebsiteApplication({ frontendDirectory: resolve('dist/frontend/client'),
      dynamicClientDirectory: resolve('dist/dynamic-share/client'), production: false, share: { kind: 'forward', apiOrigin } })
    website = await openNativeHttp({ host: '127.0.0.1', port: ports[0]!.port, metadata: createNativeRequestMetadata(),
      handle: options.full ? createNativeBrowserControlHandler(application, apiOrigin) : application, onError: error => errors.push(error) })
    options.signal?.throwIfAborted()
    const fatal = task ? Promise.race([api.fatal, task.fatal]) : api.fatal
    return { siteOrigin, apiOrigin, postgres, s3, errors, fatal, mailAccepted: () => mail?.accepted() ?? 0, close }
  } catch (error) {
    try { await close() } catch (cleanupError) {
      // 同时保留启动与清理错误，避免资源回收失败被启动取消掩盖。
      throw new AggregateError([error, cleanupError], 'Native browser startup cleanup failed', { cause: cleanupError })
    }
    throw error
  }
}
