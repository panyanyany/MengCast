import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createRequire } from 'node:module'
import { createConnection } from 'node:net'
import { mkdir, writeFile } from 'node:fs/promises'
import { Client } from 'pg'
import { expect, it, vi } from 'vitest'
import { integrationTargets } from '../../vitest.integration.config'
import { reserveNativeBrowserPort } from '../e2e/native-full-support'

/** 真正启动runner并在构建前后发送SIGTERM；只观测和清理本次新增的唯一schema。 */
it('原生浏览器runner启动期SIGTERM退出0并释放本次schema与预留端口', async () => {
  const sitePort = 39178, apiPort = sitePort + 1
  const reservations: Awaited<ReturnType<typeof reserveNativeBrowserPort>>[] = []
  try {
    reservations.push(await reserveNativeBrowserPort(sitePort))
    reservations.push(await reserveNativeBrowserPort(apiPort))
  } finally { await Promise.all(reservations.map(port => port.close())) }
  const executable = (await promisify(execFile)('pnpm', ['exec', 'which', 'tsx'])).stdout.trim()
  const loader = createRequire(executable).resolve('tsx')
  const database = new Client({ connectionString: integrationTargets(process.env).databaseUrl, connectionTimeoutMillis: 1000 })
  await database.connect()
  const schemas = async () => (await database.query<{ nspname: string }>("SELECT nspname FROM pg_namespace WHERE nspname ~ '^shrimpreel_test_[a-f0-9]{32}$'")).rows.map(row => row.nspname)
  const before = new Set(await schemas())
  const child = spawn(process.execPath, ['--import', loader, 'tests/e2e/native-full-server.ts'], {
    env: { ...process.env, E2E_PORT: String(sitePort) }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = '', ownedSchema: string | undefined
  child.stdout.on('data', () => {})
  child.stderr.on('data', data => { stderr += String(data) })
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject); child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  try {
    await vi.waitFor(async () => {
      const added = (await schemas()).filter(schema => !before.has(schema))
      expect(added).toHaveLength(1); ownedSchema = added[0]
      await new Promise<void>((resolve, reject) => {
        const socket = createConnection(sitePort, '127.0.0.1')
        socket.once('connect', () => { socket.destroy(); resolve() }); socket.once('error', reject)
      })
    }, { timeout: 10_000, interval: 50 })
    child.kill('SIGTERM')
    const result = await exited
    await mkdir('.tmp/static-frontend-vps-api/S62.5.10', { recursive: true })
    const remaining = (await schemas()).includes(ownedSchema!)
    await writeFile('.tmp/static-frontend-vps-api/S62.5.10/startup-shutdown-observation.json', JSON.stringify({ pid: child.pid,
      schema: ownedSchema, result, schemaRemaining: remaining, sitePort, apiPort }, null, 2))
    expect(result).toEqual({ code: 0, signal: null })
    expect(remaining).toBe(false)
    for (const port of [sitePort, apiPort]) {
      const reservation = await reserveNativeBrowserPort(port); await reservation.close()
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited
    await writeFile('.tmp/static-frontend-vps-api/S62.5.10/startup-shutdown.stderr.log', stderr)
    // RED时旧runner没有signal处理；也只删除此测试已证明的独占新增schema。
    if (ownedSchema && /^shrimpreel_test_[a-f0-9]{32}$/.test(ownedSchema) && !before.has(ownedSchema))
      await database.query(`DROP SCHEMA IF EXISTS "${ownedSchema}" CASCADE`)
    await database.end()
  }
}, 20_000)
