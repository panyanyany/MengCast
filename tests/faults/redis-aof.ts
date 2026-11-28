import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import Redis from 'ioredis'
import { Queue } from 'bullmq'
import { openOwnedRedis } from './owned-redis'
import { createPostgresHarness } from '../integration/postgres-harness'
import { createAccountS3Fixture } from '../integration/native-account-s3-fixture'
import { backupConnection } from '../integration/postgres-restore-harness'
import { integrationTargets } from '../../vitest.integration.config'
import { parseNativeConfiguration } from '../../src/runtime/native-config'
import { seedNativeDevelopment } from '../../src/runtime/native-development-seed'
import { nativeQueueOptions } from '../../src/runtime/native-resources'
import { site } from '../../src/config/site'

// 显式选择故障实验；普通测试或误执行不得创建依赖或启动产品进程。
if (process.env.RUN_ISOLATED_E8 !== '1') throw new Error('Set RUN_ISOLATED_E8=1 to opt into this isolated fault experiment')
await mkdir(resolve('.tmp/faults'), { recursive: true, mode: 0o700 })
const root = await mkdtemp(resolve('.tmp/faults/redis-aof-'))
await writeFile(resolve('.tmp/faults/redis-aof-latest.json'), JSON.stringify({ root, controllerPid: process.pid, state: 'preparing' }))
let failure: unknown
let failed = false
let interrupted = false
const onSignal = () => { interrupted = true }
process.on('SIGTERM', onSignal); process.on('SIGINT', onSignal)
const events: unknown[] = [], children = new Set<ReturnType<typeof spawn>>()
const childLogs = new Map<number, { kind: string; stdout: string; stderr: string }>()
const record = (kind: string, facts: object = {}) => events.push({ at: new Date().toISOString(), kind, ...facts })
async function observe<T>(read: () => Promise<T>, accepts: (value: T) => boolean, label: string, timeout = 90000) {
  const deadline = Date.now() + timeout
  while (true) {
    if (interrupted) throw new Error('Isolated E8 interrupted')
    const value = await read(); if (accepts(value)) return value
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`)
    await new Promise(done => setTimeout(done, 100)) // 重试观察；不以等待时间推断业务发生。
  }
}
let pg: Awaited<ReturnType<typeof createPostgresHarness>> | undefined
let s3: Awaited<ReturnType<typeof createAccountS3Fixture>> | undefined
let redis: Awaited<ReturnType<typeof openOwnedRedis>> | undefined
let client: Redis | undefined, queue: Queue | undefined
let api: ReturnType<typeof spawn> | undefined, task: ReturnType<typeof spawn> | undefined
try {
  pg = await createPostgresHarness()
  const harness = pg
  s3 = await createAccountS3Fixture()
  redis = await openOwnedRedis(resolve(root, 'redis'))
  record('isolated-targets', { schema: pg.schema, redisPort: redis.port })
  const reserve = createServer().listen(0, '127.0.0.1'); await once(reserve, 'listening')
  const address = reserve.address(); assert(address && typeof address !== 'string')
  await new Promise<void>(done => reserve.close(() => done()))
  const origin = `http://127.0.0.1:${address.port}`, websiteOrigin = `http://localhost:${address.port}`, project = `e8-${randomUUID()}`
  const database = new URL(integrationTargets(process.env).databaseUrl); database.searchParams.set('options', `-c search_path=${pg.schema}`)
  const env = { PATH: process.env.PATH, DEPLOY_TARGET: 'vps', APP_ENV: 'development', SITE_URL: websiteOrigin, API_URL: origin,
    DATABASE_URL: database.href, REDIS_URL: redis.url, R2_ENDPOINT: s3.endpoint, R2_BUCKET_NAME: 'bucket',
    R2_ACCESS_KEY_ID: 'fixture', R2_SECRET_ACCESS_KEY: 'fixture', SESSION_SECRET: randomUUID() + randomUUID(),
    PAYMENT_PROVIDER: 'mock', VIDEO_PROVIDER: 'mock', MODERATION_PROVIDER: 'none' }
  const limit = { count: 1000, seconds: 60 }, runtime = { project, listen: { host: '127.0.0.1', port: address.port },
    limits: { auth: limit, upload: limit, generation: limit, diagnostics: limit } }
  record('public-origins', { apiOrigin: origin, websiteOrigin, websiteServerStarted: false })
  const config = parseNativeConfiguration(env, runtime)
  await seedNativeDevelopment(config, pg.schema)
  const connection = backupConnection(), service = resolve(root, 'pg_service.conf')
  const fields = { host: connection.host, port: connection.port, dbname: connection.database, user: connection.user, password: connection.password, sslmode: connection.sslmode }
  assert(Object.values(fields).every(value => !/[\r\n]/.test(String(value))))
  await writeFile(service, '[backup]\n' + Object.entries(fields).map(([key, value]) => `${key}=${value}`).join('\n'), { mode: 0o600 })
  for (const kind of ['api', 'task']) await writeFile(resolve(root, `${kind}.json`), JSON.stringify({ runtime,
    dump: { service: 'backup', serviceFile: service, schema: pg.schema }, ...(kind === 'task' ? { task: { maintenanceIntervalMs: 3600000, failureScanIntervalMs: 1000 } } : {}) }), { mode: 0o600 })
  const hashes: Record<string, string> = {}
  for (const kind of ['api', 'task']) hashes[kind] = createHash('sha256').update(await readFile(`dist/native-${kind}/main.mjs`)).digest('hex')
  record('artifact-hashes', hashes)
  const options = nativeQueueOptions(project)
  client = new Redis(redis.url, { maxRetriesPerRequest: null }); client.on('error', () => {})
  queue = new Queue(options.queueName, { prefix: options.prefix, connection: client }); queue.on('error', () => {})
  function start(kind: 'api' | 'task') {
    const child: ChildProcess = spawn(process.execPath, [resolve(`dist/native-${kind}/main.mjs`), resolve(root, `${kind}.json`)], { env: env as unknown as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] })
    children.add(child); child.on('error', error => record('child-spawn-error', { role: kind, name: error.name }))
    const logs = { kind, stdout: '', stderr: '' }; childLogs.set(child.pid ?? 0, logs)
    child.stdout?.on('data', data => { logs.stdout += String(data) }); child.stderr?.on('data', data => { logs.stderr += String(data) })
    record('start', { role: kind, pid: child.pid }); return child
  }
  async function stop(child: ReturnType<typeof spawn>, kind: string) {
    const exit = once(child, 'exit'); assert(child.kill('SIGTERM'))
    const [code, signal] = await Promise.race([exit, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${kind} stop timeout`)), 30000).unref())])
    assert.equal(code, 0); assert.equal(signal, null); children.delete(child); record('stop', { role: kind, pid: child.pid })
  }
  let cookie = ''
  async function http<T = unknown>(path: string, body?: unknown, expected = 200): Promise<T> {
    const headers: Record<string, string> = { origin: websiteOrigin, cookie }
    if (interrupted) throw new Error('Isolated E8 interrupted')
    const init: RequestInit = { headers, signal: AbortSignal.timeout(10000) }
    if (body !== undefined) { init.method = 'POST'; if (body instanceof FormData) init.body = body; else { headers['content-type'] = 'application/json'; init.body = JSON.stringify(body) } }
    const response = await fetch(origin + path, init)
    if (response.headers.get('set-cookie')) cookie = response.headers.get('set-cookie')!.split(';')[0]!
    assert.equal(response.status, expected, `HTTP ${path}`); return response.json() as Promise<T>
  }
  async function readyApi() { await observe(async () => { try { return (await fetch(origin + '/api/health', { signal: AbortSignal.timeout(1000) })).status } catch { return 0 } }, value => value === 200, 'API health') }
  async function readyTask() { await observe(() => queue!.getWorkers(), value => value.length === 1, 'one task worker') }
  async function createGeneration() {
    const form = new FormData(); form.set('file', new Blob([await readFile('tests/fixtures/photo.jpg')], { type: 'image/jpeg' }), 'photo.jpg')
    const upload = await http<{ upload: { id: string } }>('/api/uploads', form, 201)
    const result = await http<{ generation: { id: string } }>('/api/generations', { uploadId: upload.upload.id, durationId: site.durations[0]!.id, styleId: site.styles[0]!.id }, 201)
    return result.generation.id as string
  }
  const row = async (id: string) => (await harness.pool.query('SELECT id,status,created_at,credits_cost,refunded,attempts FROM generations WHERE id=$1', [id])).rows[0]
  api = start('api'); await readyApi()
  await http('/api/auth/dev-login', { email: 'e8-isolated@example.com' })
  const order = await http<{ orderId: string }>('/api/checkout', { packageId: site.packages.at(-1)!.id, locale: 'en' })
  await http('/api/mock-payments/complete', { orderId: order.orderId, outcome: 'paid' })
  const a = await createGeneration(), beforeA = await row(a)
  task = start('task'); await readyTask()
  await observe(() => row(a), value => value.status === 'processing', 'A consumer started')
  await stop(api, 'api'); api = undefined
  await observe(() => row(a), value => value.status === 'succeeded', 'consumer completes while API absent')
  record('api-absent-completed', { id: a, taskPid: task.pid })
  api = start('api'); await readyApi(); await stop(task, 'task'); task = undefined
  const b = await createGeneration(), beforeB = await row(b)
  assert.equal(beforeB.status, 'queued'); const waitingBefore = await queue.getWaitingCount(); assert(waitingBefore > 0)
  record('task-absent-durable', { id: b, apiPid: api.pid, waitingBefore })
  // 独占Redis实际正常关闭并同目录恢复；AOF必须真实载回消息而非DB补种。
  const configValues = await client.config('GET', 'appendonly', 'appendfsync', 'maxmemory-policy') as string[]
  const persistence = Object.fromEntries(Array.from({ length: configValues.length / 2 }, (_, index) => [configValues[index * 2], configValues[index * 2 + 1]]))
  assert.equal(persistence.appendonly, 'yes'); assert.equal(persistence.appendfsync, 'everysec'); assert.equal(persistence['maxmemory-policy'], 'noeviction')
  record('redis-config', { values: configValues, pid: redis.pid() })
  await redis.stop()
  const beforeOutage = (await harness.pool.query('SELECT COUNT(*)::int AS n FROM generations')).rows[0].n
  const started = performance.now(); const down = await fetch(origin + '/api/generations', { method: 'POST', headers: { origin: websiteOrigin, cookie, 'content-type': 'application/json' }, body: '{}' })
  const outageResponseMs = performance.now() - started
  assert.equal(down.status, 503); assert(outageResponseMs < 3000)
  assert.equal(down.headers.get('access-control-allow-origin'), websiteOrigin)
  record('api-redis-outage', { status: down.status, elapsedMs: outageResponseMs, corsPreserved: true })
  assert.equal((await harness.pool.query('SELECT COUNT(*)::int AS n FROM generations')).rows[0].n, beforeOutage)
  await redis.start(); await observe(() => queue!.getWaitingCount(), value => value === waitingBefore, 'AOF waiting restored')
  record('aof-restored', { waitingBefore, pid: redis.pid() })
  const recovered = await http<{ user: unknown }>('/api/me'); assert(recovered.user, 'same API process resumes settings GET after Redis recovery')
  record('api-redis-recovered', { apiPid: api.pid, authenticated: true })
  task = start('task'); await readyTask(); await observe(() => row(b), value => value.status === 'succeeded', 'task restart completes persisted HTTP job')
  for (const [id, before] of [[a, beforeA], [b, beforeB]] as const) {
    const after = await row(id); assert.equal(String(after.created_at), String(before.created_at)); assert.equal(after.refunded, 0); assert.equal(after.attempts, 1)
    const ledger = (await harness.pool.query('SELECT reason,delta,idempotency_key FROM credit_ledger WHERE ref_id=$1', [id])).rows
    assert.equal(ledger.filter(entry => entry.delta < 0).length, 1); assert.equal(ledger.filter(entry => entry.delta > 0).length, 0)
    record('generation-verified', { id, before, after, ledger })
  }
  // 明确发送重复/迟到消息；仍通过真实消费者处理，随后复核账务和原时间。
  for (const id of [a, b]) {
    const before = await row(id)
    for (const kind of ['submit', 'poll'] as const) {
      const duplicate = await queue.add(kind, { kind, generationId: id })
      await observe(() => duplicate.getState(), value => value === 'completed', `duplicate ${kind} completes`)
    }
    assert.deepEqual(await row(id), before)
    const count = (await harness.pool.query('SELECT COUNT(*)::int AS n FROM credit_ledger WHERE ref_id=$1 AND delta<0', [id])).rows[0].n
    assert.equal(count, 1)
  }
  const accounts = (await harness.pool.query('SELECT u.id,u.credits,(SELECT COALESCE(SUM(remaining),0) FROM credit_grants g WHERE g.user_id=u.id) AS grants,(SELECT COALESCE(SUM(delta),0) FROM credit_ledger l WHERE l.user_id=u.id) AS ledger FROM users u')).rows
  for (const account of accounts) { assert.equal(Number(account.credits), Number(account.grants)); assert.equal(Number(account.credits), Number(account.ledger)) }
  await stop(task, 'task'); task = undefined; await stop(api, 'api'); api = undefined
  const remainingPids = (await harness.pool.query('SELECT pid FROM pg_stat_activity WHERE application_name=$1', [project])).rows
  assert.equal(remainingPids.length, 0)
  const rebound = createServer().listen(address.port, '127.0.0.1'); await once(rebound, 'listening'); await new Promise<void>(done => rebound.close(() => done()))
  record('pass', { accounts, apiPortRebound: true, remainingPids })
} catch (error) {
  record('failure', { name: error instanceof Error ? error.name : typeof error })
  failure = error; failed = true
} finally {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) { const exit = once(child, 'exit'); child.kill('SIGKILL'); await exit }
  // Redis 可能仍处于断连窗口；先终止观察连接，避免清理等待离线命令。
  client?.disconnect()
  const cleanup = await Promise.allSettled([queue?.close(), s3?.close()])
  cleanup.push(...await Promise.allSettled([redis?.stop(), pg?.close()]))
  for (const [pid, logs] of childLogs) {
    await writeFile(resolve(root, `${logs.kind}-${pid}.stdout.log`), logs.stdout, { mode: 0o600 })
    await writeFile(resolve(root, `${logs.kind}-${pid}.stderr.log`), logs.stderr, { mode: 0o600 })
  }
  process.off('SIGTERM', onSignal); process.off('SIGINT', onSignal)
  record('cleanup', { failures: cleanup.filter(result => result.status === 'rejected').length })
  await writeFile(resolve(root, 'observation.json'), JSON.stringify(events, null, 2))
  await writeFile(resolve('.tmp/faults/redis-aof-latest.json'), JSON.stringify({ root, controllerPid: process.pid, state: events.some(event => (event as {kind:string}).kind === 'failure') ? 'failed' : 'terminal', cleanupFailures: cleanup.filter(result => result.status === 'rejected').length }))
  const failures = cleanup.filter(result => result.status === 'rejected')
  if (failures.length) {
    const cleanupError = new AggregateError(failures.map(result => result.reason), 'Isolated cleanup failed')
    if (failed) console.error('故障实验的次生清理失败', cleanupError)
    else { failure = cleanupError; failed = true }
  }
}

if (failed) throw failure
