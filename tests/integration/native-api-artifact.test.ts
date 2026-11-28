import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer, connect } from 'node:net'
import { once } from 'node:events'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import type { PoolClient } from 'pg'
import { beforeAll, expect, it, vi } from 'vitest'
import { resourcesFixture } from './native-resources-fixture'
import { setupInitialSubmission } from './submission-initial-contract'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { sha256Hex } from '../../src/server/util'

// 验证真正的Node产物，不能从Vitest导入TS入口冒充独立进程。
beforeAll(async () => { await promisify(execFile)('pnpm', ['build:api'], { timeout: 60_000 }) }, 65_000)
async function fixture() {
  const h = await setupInitialSubmission('postgres', false), r = await resourcesFixture()
  const directory = await mkdtemp(resolve('.tmp/static-frontend-vps-api/api-artifact-'))
  let child: ReturnType<typeof spawn> | undefined
  let exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined
  let stderr = ''
  try {
    const reservation = createServer(); reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening')
    const address = reservation.address(); if (!address || typeof address === 'string') throw new Error('Missing own API port')
    const port = address.port; await new Promise<void>(done => reservation.close(() => done()))
    const c = r.configuration, database = new URL(c.databaseUrl)
    database.searchParams.set('options', `-c search_path=${h.schema!}`)
    const file = join(directory, 'host.json')
    await writeFile(file, JSON.stringify({ runtime: { project: c.project, listen: { host: '127.0.0.1', port }, limits: c.limits },
      dump: { service: 'backup', serviceFile: join(directory, 'pg_service.conf'), schema: h.schema! } }), { mode: 0o600 })
    await createPostgresSessionStore(h.pool!).create({ id: await sha256Hex('artifact-owner'), userId: 'owner', expiresAt: '2099', createdAt: '2035', ip: null, userAgent: null })
    child = spawn(process.execPath, [resolve('dist/native-api/main.mjs'), file], { stdio: ['ignore', 'pipe', 'pipe'], env: {
      PATH: process.env.PATH, DEPLOY_TARGET: 'vps', APP_ENV: 'development', SITE_URL: c.public.siteUrl, API_URL: c.public.apiUrl,
      DATABASE_URL: database.toString(), REDIS_URL: c.redisUrl, R2_ENDPOINT: c.storage.endpoint, R2_BUCKET_NAME: c.storage.bucket,
      R2_ACCESS_KEY_ID: c.storage.accessKeyId, R2_SECRET_ACCESS_KEY: c.storage.secretAccessKey, SESSION_SECRET: c.session.secret,
      PAYMENT_PROVIDER: 'mock', VIDEO_PROVIDER: 'mock', MODERATION_PROVIDER: 'none',
    } as unknown as NodeJS.ProcessEnv })
    child.stdout?.on('data', () => {})
    child.stderr?.on('data', data => { stderr += String(data) })
    exited = new Promise((done, reject) => {
      child!.once('error', reject); child!.once('exit', (code, signal) => done({ code, signal }))
    })
    const origin = `http://127.0.0.1:${port}`
    await vi.waitFor(async () => {
      if (child!.exitCode !== null) throw new Error('Native artifact exited before readiness')
      expect((await fetch(origin + '/api/health')).status).toBe(200)
    }, { timeout: 10_000 })
    return { h, r, child, exited, origin, stderr: () => stderr,
      async close() {
        try {
          if (child!.exitCode === null && child!.signalCode === null) child!.kill('SIGTERM')
          await vi.waitFor(() => expect(child!.exitCode !== null || child!.signalCode !== null).toBe(true), { timeout: 10_000 })
          await exited
        } finally {
          if (child!.exitCode === null && child!.signalCode === null) child!.kill('SIGKILL')
          await writeFile(join(directory, 'stderr.log'), stderr, { mode: 0o600 })
          try { await r.close() } finally { await h.close() }
        }
      } }
  } catch (error) {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited
    await writeFile(join(directory, 'stderr.log'), stderr, { mode: 0o600 })
    try { await r.close() } finally { await h.close() }
    throw error
  }
}
/** 真实指定PID与socket都释放，不能拿close调用计数替代。 */
async function released(f: Awaited<ReturnType<typeof fixture>>) {
  await vi.waitFor(async () => {
    expect(await f.r.pids()).toEqual([])
    expect(f.r.redisSockets.size).toBe(0); expect(f.r.httpSockets.size).toBe(0)
  })
}
it('产物真实session/CORS；SIGTERM立即停新请求并排空PG在途，重复信号仍exit0', async () => {
  const f = await fixture()
  let lock: PoolClient | undefined
  try {
    const init = { headers: { cookie: 'sid=artifact-owner', origin: 'http://localhost:3000' } }
    const me = await fetch(f.origin + '/api/me', init)
    expect(me.status).toBe(200); expect(await me.json()).toMatchObject({ user: { id: 'owner', credits: 10 } })
    expect(me.headers.get('access-control-allow-origin')).toBe('http://localhost:3000')
    lock = await f.h.pool!.connect(); await lock.query('BEGIN'); await lock.query('LOCK TABLE users IN ACCESS EXCLUSIVE MODE')
    let requestError: unknown
    const pending = fetch(f.origin + '/api/me', init).catch(error => { requestError = error; return null })
    await vi.waitFor(async () => {
      const rows = await f.h.pool!.query(`SELECT pid FROM pg_stat_activity WHERE application_name=$1 AND cardinality(pg_blocking_pids(pid))>0`, [f.r.configuration.project])
      expect(rows.rows).toHaveLength(1)
    })
    f.child.kill('SIGTERM')
    // 新连接准入用全新TCP socket观察，避免HTTP池重用既有连接混淆drain。
    await vi.waitFor(async () => {
      await expect(new Promise<void>((done,reject) => {
        const socket = connect({ host: '127.0.0.1',port: Number(new URL(f.origin).port) })
        socket.once('connect',() => { socket.destroy(); done() }); socket.once('error',reject)
      })).rejects.toMatchObject({ code: 'ECONNREFUSED' })
    })
    expect(f.child.exitCode).toBeNull(); expect(f.child.signalCode).toBeNull()
    expect((await f.r.pids()).length).toBeGreaterThan(0)
    f.child.kill('SIGTERM')
    await lock.query('COMMIT'); lock.release(); lock = undefined
    const response = await pending
    expect(requestError).toBeUndefined(); expect(response?.status).toBe(200); await response?.arrayBuffer()
    expect(await f.exited).toEqual({ code: 0, signal: null }); await released(f)
  } finally {
    try { if (lock) { await lock.query('ROLLBACK'); lock.release() } } finally { await f.close() }
  }
}, 25_000)
it('实际idle PG终止令Node产物fatal退出1，原driver堆栈可定位且不输出配置秘密', async () => {
  const f = await fixture()
  try {
    const pids = await f.r.pids(); expect(pids).toHaveLength(1)
    expect((await f.h.pool!.query('SELECT pg_terminate_backend($1) AS terminated', [pids[0]])).rows).toEqual([{ terminated: true }])
    expect(await f.exited).toEqual({ code: 1, signal: null }); await released(f)
    expect(f.stderr()).toContain('57P01')
    expect(f.stderr()).not.toContain(f.r.configuration.session.secret)
    expect(f.stderr()).not.toContain(f.r.configuration.databaseUrl)
  } finally { await f.close() }
}, 20_000)
