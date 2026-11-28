import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readdir, symlink, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { taskHostFixture } from './native-task-host-fixture'
import { backupConnection } from './postgres-restore-harness'

/** 使用随机回环端口与完整项目副本，绝不借用或覆盖开发者的.local配置。 */
async function port() {
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing development fixture port')
  await new Promise<void>(done => server.close(() => done()))
  return address.port
}
/** 只终止本用例独占组；组已退出属正常，未知系统错误继续上抛。 */
function stopDevelopmentGroup(pid: number) {
  try { process.kill(-pid, 'SIGTERM') }
  catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error }
}
it('原生统一命令真实构建、初始化、三服务就绪且SIGTERM整组停止', async () => {
  const f = await taskHostFixture(), root = await mkdtemp(resolve('.tmp/static-frontend-vps-api/development-native-'))
  let child: ReturnType<typeof spawn> | undefined, exited: Promise<number | null> | undefined
  let log = ''
  try {
    for (const directory of ['src', 'scripts', 'seed', 'migrations', 'public', 'ops']) {
      await cp(directory, resolve(root, directory), { recursive: true })
    }
    for (const name of await readdir('.')) {
      if (/^(?:vite.*\.ts|tsconfig.*\.json|package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|wrangler.*\.jsonc|\.npmrc)$/.test(name)) {
        await cp(name, resolve(root, name))
      }
    }
    await symlink(resolve('node_modules'), resolve(root, 'node_modules'), 'dir')
    const privateRoot = resolve(root, '.local/runtime'); await mkdir(privateRoot, { recursive: true })
    const apiPort = await port(), sitePort = await port(), c = f.configuration
    const api = `http://127.0.0.1:${apiPort}`, website = `http://127.0.0.1:${sitePort}`
    const connection = backupConnection(), service = resolve(privateRoot, 'pg_service.conf')
    const fields = { host: connection.host, port: connection.port, dbname: connection.database,
      user: connection.user, password: connection.password, sslmode: connection.sslmode }
    await writeFile(service, '[backup]\n' + Object.entries(fields).map(([key, value]) => `${key}=${value}`).join('\n') + '\n', { mode: 0o600 })
    const input = { runtime: { project: c.project, listen: { host: '127.0.0.1', port: apiPort }, limits: c.limits },
      dump: { service: 'backup', serviceFile: service, schema: f.h.schema! }, dynamicDirectory: resolve(root, 'dist/dynamic-share') }
    await writeFile(resolve(privateRoot, 'api.json'), JSON.stringify(input), { mode: 0o600 })
    await writeFile(resolve(privateRoot, 'task.json'), JSON.stringify({ ...input,
      task: { maintenanceIntervalMs: 60_000, failureScanIntervalMs: 60_000 } }), { mode: 0o600 })
    const values = { DEPLOY_TARGET: 'vps', APP_ENV: 'development', SITE_URL: website, API_URL: api,
      DATABASE_URL: c.databaseUrl, REDIS_URL: c.redisUrl, R2_ENDPOINT: c.storage.endpoint, R2_BUCKET_NAME: c.storage.bucket,
      R2_ACCESS_KEY_ID: c.storage.accessKeyId, R2_SECRET_ACCESS_KEY: c.storage.secretAccessKey, SESSION_SECRET: c.session.secret,
      PAYMENT_PROVIDER: 'mock', VIDEO_PROVIDER: 'mock', MODERATION_PROVIDER: 'none' }
    await writeFile(resolve(root, '.env'), Object.entries(values).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join('\n'), { mode: 0o600 })
    // 只给外层进程必要系统环境，由实际命令加载副本中的私有环境文件。
    child = spawn('pnpm', ['dev'], {
      cwd: root, detached: true, env: { PATH: process.env.PATH, HOME: process.env.HOME } as unknown as NodeJS.ProcessEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout!.on('data', value => { log += String(value) }); child.stderr!.on('data', value => { log += String(value) })
    exited = new Promise((done, reject) => { child!.once('error', reject); child!.once('exit', done) })
    await vi.waitUntil(async () => {
      if (child!.exitCode !== null) throw new Error('Unified development exited before readiness')
      try {
        if ((await fetch(api + '/api/health')).status !== 200) return false
        const page = await fetch(website + '/zh/pricing', { signal: AbortSignal.timeout(15_000) })
        return page.status === 200 && (await page.text()).includes('lang="zh-CN"') && (await f.queue.getWorkers()).length === 1
      } catch (error) {
        // 只等待尚未监听和首轮编译超时；子进程退出或测试程序错误及时报告。
        if (error instanceof TypeError || error instanceof DOMException) return false
        throw error
      }
    }, { timeout: 180_000, interval: 1000 })
    expect(log).toContain('Native development seed complete')
    for (const path of ['/dashboard/settings', '/zh/dashboard/orders/development-order', '/admin/users']) {
      const response = await fetch(website + path)
      expect(response.status, path).toBe(200)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    }
    const share = await fetch(website + '/zh/v/abcdefghijklmnop')
    expect(share.status).toBe(404)
    expect(share.headers.get('content-security-policy-report-only')).toContain('nonce-')
    const asset = (await share.text()).match(/(?:src|href)="(\/backend-assets\/[^"?#]+\.js)"/)?.[1]
    expect(asset).toBeTruthy()
    expect((await fetch(website + asset!)).status).toBe(200)
    expect((await fetch(website + '/robots.txt')).status).toBe(200)
    for (const path of ['/api/me', '/media/private', '/unknown-route', '/backend-assets/private.env']) {
      expect((await fetch(website + path)).status, path).toBe(404)
    }
    // pnpm是外层包装；终端停止作用于独占进程组，不能只杀包装PID而遗留实际服务。
    stopDevelopmentGroup(child.pid!)
    await exited
    expect(child.exitCode === 0 || child.signalCode === 'SIGTERM').toBe(true)
    await vi.waitUntil(async () => {
      const listening = await Promise.allSettled([fetch(api + '/api/health', { signal: AbortSignal.timeout(1000) }),
        fetch(website + '/zh/pricing', { signal: AbortSignal.timeout(1000) })])
      return listening.every(result => result.status === 'rejected') && (await f.queue.getWorkers()).length === 0
    }, { timeout: 30_000, interval: 250 })
  } finally {
    // 失败也回收本次子树；日志在私有临时目录保留，不把环境对象写进断言。
    try {
      if (child?.pid) stopDevelopmentGroup(child.pid)
      if (child) {
        try { await vi.waitFor(() => expect(child!.exitCode !== null || child!.signalCode !== null).toBe(true), { timeout: 30_000 }) }
        finally {
          // 独立进程组只含本测试子树，超时强制回收也不触碰其它开发服务。
          if (child.exitCode === null && child.signalCode === null && child.pid) process.kill(-child.pid, 'SIGKILL')
        }
      }
      await exited
    } finally {
      try { await writeFile(resolve(root, 'development.log'), log, { mode: 0o600 }) }
      finally { await f.close() }
    }
  }
}, 240_000)
