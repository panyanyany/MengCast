import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { taskHostFixture } from './native-task-host-fixture'
import { backupConnection } from './postgres-restore-harness'

it('真实独立PM2双进程持有原生API/任务，分别重启不影响另一进程', async () => {
  const f = await taskHostFixture(), root = await mkdtemp(resolve('.tmp/static-frontend-vps-api/pm2-native-'))
  const name = root.split('/').at(-1)!, run = promisify(execFile)
  // 子进程仅接工具白名单，不继承测试连接密钥；全局应用Env类型不适用于PM2。
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, PM2_HOME: resolve(root, 'pm2-home'), NO_COLOR: '1' } as unknown as NodeJS.ProcessEnv
  const pm2 = (...args: string[]) => run('pm2', args, { env, encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024 })
  const socket = createServer(); socket.listen(0, '127.0.0.1'); await once(socket, 'listening')
  const address = socket.address(); if (!address || typeof address === 'string') throw new Error('Missing isolated PM2 API port')
  await new Promise<void>(done => socket.close(() => done()))
  const config = resolve(root, 'ops/ecosystem.config.cjs'), privateRoot = resolve(root, '.local/runtime')
  let daemon = false, stage = 'setup'
  const failures: unknown[] = []
  try {
    await mkdir(resolve(root, 'ops'), { recursive: true }); await mkdir(privateRoot, { recursive: true, mode: 0o700 })
    await writeFile(resolve(root, 'package.json'), JSON.stringify({ name, type: 'module' }))
    await writeFile(config, await readFile('ops/ecosystem.config.cjs'))
    await cp('dist/native-api', resolve(root, 'dist/native-api'), { recursive: true })
    await cp('dist/native-task', resolve(root, 'dist/native-task'), { recursive: true })
    const c = f.configuration, connection = backupConnection(), service = resolve(privateRoot, 'pg_service.conf')
    const fields = { host: connection.host, port: connection.port, dbname: connection.database, user: connection.user, password: connection.password, sslmode: connection.sslmode }
    await writeFile(service, '[backup]\n' + Object.entries(fields).map(([key, value]) => `${key}=${value}`).join('\n') + '\n', { mode: 0o600 })
    const input = { runtime: { project: c.project, listen: { host: '127.0.0.1', port: address.port }, limits: c.limits },
      dump: { service: 'backup', serviceFile: service, schema: f.h.schema! } }
    await writeFile(resolve(privateRoot, 'api.json'), JSON.stringify(input), { mode: 0o600 })
    await writeFile(resolve(privateRoot, 'task.json'), JSON.stringify({ ...input, task: { maintenanceIntervalMs: 60_000, failureScanIntervalMs: 60_000 } }), { mode: 0o600 })
    const values = { DEPLOY_TARGET: 'vps', APP_ENV: 'development', SITE_URL: c.public.siteUrl, API_URL: c.public.apiUrl,
      DATABASE_URL: c.databaseUrl, REDIS_URL: c.redisUrl, R2_ENDPOINT: c.storage.endpoint, R2_BUCKET_NAME: c.storage.bucket,
      R2_ACCESS_KEY_ID: c.storage.accessKeyId, R2_SECRET_ACCESS_KEY: c.storage.secretAccessKey, SESSION_SECRET: c.session.secret,
      PAYMENT_PROVIDER: 'mock', VIDEO_PROVIDER: 'mock', MODERATION_PROVIDER: 'none' }
    await writeFile(resolve(root, '.env'), Object.entries(values).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join('\n'), { mode: 0o600 })
    daemon = true; await pm2('start', config)
    const origin = `http://127.0.0.1:${address.port}`
    const healthy = () => vi.waitFor(async () => expect((await fetch(origin + '/api/health')).status).toBe(200), { timeout: 15_000 })
    const workersReady = () => vi.waitFor(async () => expect((await f.queue.getWorkers()).length).toBe(1), { timeout: 15_000 })
    stage = 'readiness'; await healthy(); await workersReady()
    await vi.waitFor(() => expect([...f.s3.objects.keys()].some(key => key.startsWith('backups/postgres/'))).toBe(true), { timeout: 15_000 })
    // 只提取非敏感PID，不在断言失败时输出PM2环境对象。
    async function pids() {
      const entries = JSON.parse((await pm2('jlist')).stdout) as Array<{ name: string; pid: number }>
      return Object.fromEntries(entries.filter(entry => entry.name.startsWith(name)).map(entry => [entry.name, entry.pid]))
    }
    const before = await pids(); expect(Object.keys(before)).toHaveLength(2)
    stage = 'restart-api'; await pm2('restart', `${name}-api`); await healthy()
    const afterApi = await pids()
    expect(afterApi[`${name}-api`]).not.toBe(before[`${name}-api`])
    expect(afterApi[`${name}-task`]).toBe(before[`${name}-task`])
    stage = 'restart-task'; await pm2('restart', `${name}-task`); await workersReady(); await healthy()
    const afterTask = await pids()
    expect(afterTask[`${name}-api`]).toBe(afterApi[`${name}-api`])
    expect(afterTask[`${name}-task`]).not.toBe(afterApi[`${name}-task`])
  } catch (error) {
    failures.push(new Error(`PM2 acceptance failed at ${stage}`, { cause: error }))
  } finally {
    const stopped = await Promise.allSettled([daemon ? pm2('kill') : Promise.resolve()])
    const closed = await Promise.allSettled([f.close()])
    for (const result of [...stopped, ...closed]) if (result.status === 'rejected') failures.push(result.reason)
  }
  if (failures.length) throw new AggregateError(failures, 'PM2 acceptance failed')
}, 90_000)
