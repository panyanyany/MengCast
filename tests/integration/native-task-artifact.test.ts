import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import type { PoolClient } from 'pg'
import { beforeAll, expect, it, vi } from 'vitest'
import { taskHostFixture } from './native-task-host-fixture'
import { backupConnection } from './postgres-restore-harness'

beforeAll(async () => { await promisify(execFile)('pnpm', ['build:task'], { timeout: 60_000 }) }, 65_000)
/** 真实独立Node产物，不以导入TS宿主冒进程；私有JSON/service和stderr只写0600临时工件。 */
async function fixture(failStartup = false) {
  const f = await taskHostFixture(), directory = await mkdtemp(resolve('.tmp/static-frontend-vps-api/task-artifact-'))
  let child: ReturnType<typeof spawn> | undefined, exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined
  let stdout = '', stderr = ''
  try {
    const c = f.configuration, service = join(directory, 'pg_service.conf'), connection = backupConnection()
    const fields = { host: connection.host, port: connection.port, dbname: connection.database,
      user: connection.user, password: connection.password, sslmode: connection.sslmode }
    if (Object.values(fields).some(value => /[\r\n]/.test(String(value)))) throw new Error('Invalid isolated libpq field')
    await writeFile(service, '[backup]\n' + Object.entries(fields).map(([key, value]) => `${key}=${value}`).join('\n') + '\n', { mode: 0o600 })
    const file = join(directory, 'host.json')
    await writeFile(file, JSON.stringify({ runtime: { project: c.project, listen: c.listen, limits: c.limits },
      dump: { service: 'backup', serviceFile: service, schema: f.h.schema! },
      task: { maintenanceIntervalMs: 60_000, failureScanIntervalMs: 60_000 } }), { mode: 0o600 })
    if (failStartup) f.s3.failMethod('GET')
    child = spawn(process.execPath, [resolve('dist/native-task/main.mjs'), file], { stdio: ['ignore', 'pipe', 'pipe'], env: {
      PATH: process.env.PATH, DEPLOY_TARGET: 'vps', APP_ENV: 'development', SITE_URL: c.public.siteUrl, API_URL: c.public.apiUrl,
      DATABASE_URL: c.databaseUrl, REDIS_URL: c.redisUrl, R2_ENDPOINT: c.storage.endpoint, R2_BUCKET_NAME: c.storage.bucket,
      R2_ACCESS_KEY_ID: c.storage.accessKeyId, R2_SECRET_ACCESS_KEY: c.storage.secretAccessKey, SESSION_SECRET: c.session.secret,
      PAYMENT_PROVIDER: 'mock', VIDEO_PROVIDER: 'mock', MODERATION_PROVIDER: 'none',
    } as unknown as NodeJS.ProcessEnv })
    child.stdout?.on('data', data => { stdout += String(data) }); child.stderr?.on('data', data => { stderr += String(data) })
    exited = new Promise((done, reject) => { child!.once('error', reject); child!.once('exit', (code, signal) => done({ code, signal })) })
    return { ...f, child, stdout: () => stdout, stderr: () => stderr,
      async ready() {
        await vi.waitFor(() => {
          if (child!.exitCode !== null) throw new Error('Task artifact exited before readiness')
          expect(stdout).toContain('Native task host ready')
          expect([...f.s3.objects.keys()].some(key => key.startsWith('backups/postgres/'))).toBe(true)
        }, { timeout: 15_000 })
      },
      async exited() {
        await vi.waitFor(() => expect(child!.exitCode !== null || child!.signalCode !== null).toBe(true), { timeout: 15_000 })
        return exited!
      },
      async close() {
        try {
          if (child!.exitCode === null && child!.signalCode === null) child!.kill('SIGTERM')
          await vi.waitFor(() => expect(child!.exitCode !== null || child!.signalCode !== null).toBe(true), { timeout: 15_000 })
          await exited
        } finally {
          if (child!.exitCode === null && child!.signalCode === null) child!.kill('SIGKILL')
          await writeFile(join(directory, 'stderr.log'), stderr, { mode: 0o600 }); await f.close()
        }
      } }
  } catch (error) {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited; await writeFile(join(directory, 'stderr.log'), stderr, { mode: 0o600 }); await f.close(); throw error
  }
}

it('真正task产物独立消费，PG在途submit期间双SIGTERM保补poll并exit0，新消息仍waiting', async () => {
  const f = await fixture()
  let lock: PoolClient | undefined
  try {
    await f.ready()
    lock = await f.h.pool!.connect(); await lock.query('BEGIN'); await lock.query("SELECT id FROM users WHERE id='owner' FOR UPDATE")
    const job = await f.queue.add('submit', { kind: 'submit', generationId: 'generation' })
    await vi.waitFor(async () => {
      expect((await f.h.pool!.query('SELECT pid FROM pg_stat_activity WHERE application_name=$1 AND cardinality(pg_blocking_pids(pid))>0', [f.configuration.project])).rows.length).toBeGreaterThan(0)
    })
    f.child.kill('SIGTERM')
    const late = await f.queue.add('submit', { kind: 'submit', generationId: 'other-generation' })
    expect(await late.getState()).toBe('waiting'); expect(f.child.exitCode).toBeNull(); expect(f.child.signalCode).toBeNull()
    f.child.kill('SIGTERM')
    await lock.query('COMMIT'); lock.release(); lock = undefined
    expect(await f.exited()).toEqual({ code: 0, signal: null })
    expect(await job.getState()).toBe('completed'); expect(await late.getState()).toBe('waiting')
    expect((await f.queue.getJobs(['wait', 'delayed'])).filter(job => job.data.kind === 'poll')).toHaveLength(1)
    expect(await f.resources.pids()).toEqual([])
  } finally {
    try { if (lock) { await lock.query('ROLLBACK'); lock.release() } } finally { await f.close() }
  }
}, 30000)

it('真正task产物的idle PG故障保57P01原stack且exit1，不输出私有配置', async () => {
  const f = await fixture()
  try {
    await f.ready()
    const pids = await f.resources.pids(); expect(pids.length).toBeGreaterThan(0)
    await f.h.pool!.query('SELECT pg_terminate_backend($1)', [pids[0]])
    expect(await f.exited()).toEqual({ code: 1, signal: null }); expect(await f.resources.pids()).toEqual([])
    expect(f.stderr()).toContain('57P01'); expect(f.stderr()).not.toContain(f.configuration.databaseUrl)
    expect(f.stderr()).not.toContain(f.configuration.session.secret)
  } finally { await f.close() }
}, 25000)

it('真正task产物SDK启动失败退出1，无ready日志或遗留PG连接', async () => {
  const f = await fixture(true)
  try {
    expect(await f.exited()).toEqual({ code: 1, signal: null })
    expect(f.stdout()).not.toContain('Native task host ready'); expect(await f.resources.pids()).toEqual([])
  } finally { await f.close() }
}, 25000)
