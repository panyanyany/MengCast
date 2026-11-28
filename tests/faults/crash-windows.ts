import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import Redis from 'ioredis'
import { openRedisCommandGate } from './redis-command-gate'
import { openFalHttpFixture } from './fal-http-fixture'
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
if (process.env.RUN_ISOLATED_E3 !== '1') throw new Error('Set RUN_ISOLATED_E3=1 to opt into this isolated fault experiment')
await mkdir(resolve('.tmp/faults'), { recursive: true, mode: 0o700 })
const root = await mkdtemp(resolve('.tmp/faults/crash-windows-'))
await writeFile(resolve('.tmp/faults/crash-windows-latest.json'), JSON.stringify({ root, controllerPid: process.pid, state: 'preparing' }))
let failure: unknown
let failed = false
let interrupted = false
const onSignal = () => { interrupted = true }
process.on('SIGTERM', onSignal); process.on('SIGINT', onSignal)
const events: unknown[] = [], children = new Set<ReturnType<typeof spawn>>()
const childLogs = new Map<number, { kind: string; stdout: string; stderr: string }>()
const record = (kind: string, facts: object = {}) => { const at=new Date().toISOString();events.push({at,kind,...facts});process.stdout.write(at+' '+kind+'\n') }
async function observe<T>(read: () => Promise<T>, accepts: (value: T) => boolean, label: string, timeout = 90000) {
  const deadline = Date.now() + timeout
  while (true) {
    if (interrupted) throw new Error('Isolated E3 interrupted')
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
let gate: Awaited<ReturnType<typeof openRedisCommandGate>> | undefined
const fal = await openFalHttpFixture()
let lock: import('pg').PoolClient | undefined
try {
  pg = await createPostgresHarness()
  const harness = pg
  s3 = await createAccountS3Fixture()
  redis = await openOwnedRedis(resolve(root, 'redis'))
  record('isolated-targets', { schema: pg.schema, redisPort: redis.port })
  const reserve = createServer().listen(0, '127.0.0.1'); await once(reserve, 'listening')
  const address = reserve.address(); assert(address && typeof address !== 'string')
  await new Promise<void>(done => reserve.close(() => done()))
  const origin = `http://127.0.0.1:${address.port}`, websiteOrigin = `http://localhost:${address.port}`, project = `e3-${randomUUID()}`
  const database = new URL(integrationTargets(process.env).databaseUrl); database.searchParams.set('options', `-c search_path=${pg.schema}`)
  const env = { PATH: process.env.PATH, DEPLOY_TARGET: 'vps', APP_ENV: 'development', SITE_URL: websiteOrigin, API_URL: origin,
    DATABASE_URL: database.href, REDIS_URL: redis.url, R2_ENDPOINT: s3.endpoint, R2_BUCKET_NAME: 'bucket',
    R2_ACCESS_KEY_ID: 'fixture', R2_SECRET_ACCESS_KEY: 'fixture', SESSION_SECRET: randomUUID() + randomUUID(),
    PAYMENT_PROVIDER: 'mock', VIDEO_PROVIDER: 'fal', FAL_KEY: 'e3-synthetic-fal-key', MODERATION_PROVIDER: 'none', E3_FAL_FIXTURE_ORIGIN: fal.origin }
  const limit = { count: 1000, seconds: 60 }, runtime = { project, listen: { host: '127.0.0.1', port: address.port },
    limits: { auth: limit, upload: limit, generation: limit, diagnostics: limit } }
  gate = await openRedisCommandGate(redis.url,project)
  env.REDIS_URL=gate.url
  const config = parseNativeConfiguration(env, runtime)
  await seedNativeDevelopment(config, pg.schema)
  const connection = backupConnection(), service = resolve(root, 'pg_service.conf')
  const fields = { host: connection.host, port: connection.port, dbname: connection.database, user: connection.user, password: connection.password, sslmode: connection.sslmode }
  assert(Object.values(fields).every(value => !/[\r\n]/.test(String(value))))
  await writeFile(service, '[backup]\n' + Object.entries(fields).map(([key, value]) => `${key}=${value}`).join('\n'), { mode: 0o600 })
  for (const kind of ['api', 'task']) await writeFile(resolve(root, `${kind}.json`), JSON.stringify({ runtime,
    dump: { service: 'backup', serviceFile: service, schema: pg.schema }, ...(kind === 'task' ? { task: { maintenanceIntervalMs: 1000, failureScanIntervalMs: 1000 } } : {}) }), { mode: 0o600 })
  const hashes: Record<string, string> = {}
  for (const kind of ['api', 'task']) hashes[kind] = createHash('sha256').update(await readFile(`dist/native-${kind}/main.mjs`)).digest('hex')
  record('artifact-hashes', hashes)
  const options = nativeQueueOptions(project)
  client = new Redis(redis.url, { maxRetriesPerRequest: 1,connectTimeout:1000,commandTimeout:1000,retryStrategy:null,enableOfflineQueue:false }); client.on('error', () => {})
  queue = new Queue(options.queueName, { prefix: options.prefix, connection: client }); queue.on('error', () => {})
  await queue.waitUntilReady()
  function start(kind: 'api' | 'task') {
    const child: ChildProcess = spawn(process.execPath, ['--import',resolve('tests/faults/fal-transport-preload.ts'),resolve(`dist/native-${kind}/main.mjs`), resolve(root, `${kind}.json`)], { env: env as unknown as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    children.add(child); child.on('error', error => record('child-spawn-error', { role: kind, name: error.name }))
    const logs = { kind, stdout: '', stderr: '' }; childLogs.set(child.pid ?? 0, logs)
    child.stdout?.on('data', data => { logs.stdout += String(data) }); child.stderr?.on('data', data => { logs.stderr += String(data) })
    child.on('message',message=>record('transport-event',{role:kind,pid:child.pid,message}))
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
    if (interrupted) throw new Error('Isolated E3 interrupted')
    const init: RequestInit = { headers, signal: AbortSignal.timeout(10000) }
    if (body !== undefined) { init.method = 'POST'; if (body instanceof FormData) init.body = body; else { headers['content-type'] = 'application/json'; init.body = JSON.stringify(body) } }
    const response = await fetch(origin + path, init)
    if (response.headers.get('set-cookie')) cookie = response.headers.get('set-cookie')!.split(';')[0]!
    assert.equal(response.status, expected, `HTTP ${path}`); return response.json() as Promise<T>
  }
  async function readyApi() { await observe(async () => { try { return (await fetch(origin + '/api/health', { signal: AbortSignal.timeout(1000) })).status } catch { return 0 } }, value => value === 200, 'API health') }
  async function readyTask() { await observe(() => queue!.getWorkers(), value => value.length === 1, 'one task worker') }
  async function upload() {
    const form = new FormData(); form.set('file', new Blob([await readFile('tests/fixtures/photo.jpg')], { type: 'image/jpeg' }), 'photo.jpg')
    return (await http<{ upload: { id: string } }>('/api/uploads', form, 201)).upload.id as string
  }
  const generationBody=(uploadId:string)=>({ uploadId,durationId:site.durations[0]!.id,styleId:site.styles[0]!.id })
  const row=async(id:string)=>(await harness.pool.query('SELECT id,user_id,status,created_at,updated_at,credits_cost,refunded,attempts,provider_request_id FROM generations WHERE id=$1',[id])).rows[0]
  const plan=async(id:string)=>(await harness.pool.query('SELECT generation_id,phase,request_id,created_at FROM generation_submissions WHERE generation_id=$1',[id])).rows[0]
  const jobs=async(id:string)=>(await queue!.getJobs(['wait','active','delayed','paused'])).filter(job=>job.data.generationId===id)
  async function within<T>(pending:Promise<T>,label:string,timeout=15000):Promise<T> {
    let timer:ReturnType<typeof setTimeout> | undefined
    try{return await Promise.race([pending,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('Timed out: '+label)),timeout)})])}
    finally{if(timer)clearTimeout(timer)}
  }
  async function kill(child:ReturnType<typeof spawn>,kind:string) {
    const exited=once(child,'exit');assert(child.kill('SIGKILL'));const[code,signal]=await exited
    assert.equal(code,null);assert.equal(signal,'SIGKILL');children.delete(child);record('kill',{role:kind,pid:child.pid,signal})
  }
  async function facts(id:string) {
    const generation=await row(id),ledger=(await harness.pool.query('SELECT delta,idempotency_key FROM credit_ledger WHERE ref_id=$1 ORDER BY id',[id])).rows
    assert.equal(ledger.filter(value=>value.delta<0).length,1);assert.equal(ledger.filter(value=>value.delta>0).length,0)
    assert.equal(generation.refunded,0);return {generation,ledger}
  }
  api = start('api'); await readyApi()
  await http('/api/auth/dev-login', { email: 'e8-isolated@example.com' })
  const order = await http<{ orderId: string }>('/api/checkout', { packageId: site.packages.at(-1)!.id, locale: 'en' })
  await http('/api/mock-payments/complete', { orderId: order.orderId, outcome: 'paid' })
  // A：真实HTTP事务已提交，精确enqueue Lua仍未送到Redis。
  const uploadA=await upload(), heldA=gate.arm('submit')
  const pendingA=fetch(origin+'/api/generations',{method:'POST',headers:{origin:websiteOrigin,cookie,'content-type':'application/json'},body:JSON.stringify(generationBody(uploadA))})
    .then(response=>({status:response.status}),error=>({error:error instanceof Error?error.name:'unknown'}))
  const commandA=await within(heldA,'A enqueue command'), a=commandA.generationId, beforeA=await facts(a)
  assert.equal(beforeA.generation.status,'queued');assert.equal(beforeA.generation.attempts,0)
  assert.equal((await jobs(a)).length,0);assert.equal(fal.submissions.length,0)
  record('A-before-kill',{command:commandA,...beforeA,redisJobs:0})
  await kill(api!,'api');api=undefined;gate.discard();record('A-http-interrupted',{result:await pendingA})
  api=start('api');await readyApi()
  const falA=fal.nextPost();task=start('task');await readyTask()
  // 不改created_at/updated_at、不手工补队列：等待原规则真实5分钟恢复。
  const acceptedA=await observe(async()=>fal.submissions.find(value=>value.generationId===a),Boolean,'A real five-minute maintenance recovery',390000)
  assert.equal((await falA).generationId,a)
  assert(Number((await harness.pool.query('SELECT EXTRACT(EPOCH FROM(clock_timestamp()-created_at::timestamptz)) AS seconds FROM generations WHERE id=$1',[a])).rows[0].seconds)>=300)
  const ageA=(await harness.pool.query('SELECT EXTRACT(EPOCH FROM(clock_timestamp()-created_at::timestamptz)) AS seconds FROM generations WHERE id=$1',[a])).rows[0]
  record('A-recovery-provider-request',{id:a,requestId:acceptedA!.requestId,ageSeconds:Number(ageA.seconds)})
  fal.releasePost();await observe(()=>row(a),value=>value.provider_request_id===acceptedA!.requestId,'A applied receipt')
  assert.equal(fal.submissions.filter(value=>value.generationId===a).length,1)
  assert.equal(String((await facts(a)).generation.created_at),String(beforeA.generation.created_at))

  // C：远端任务号已commit，精确poll enqueue Lua未传给Redis。
  const falC=fal.nextPost(), c=(await http<{ generation: { id: string } }>('/api/generations',generationBody(await upload()),201)).generation.id as string
  const acceptedC=await within(falC,'C provider request');assert.equal(acceptedC.generationId,c)
  const heldC=gate.arm('poll',c);fal.releasePost();const commandC=await within(heldC,'C poll command')
  const beforeC=await facts(c), planC=await plan(c)
  assert.equal(beforeC.generation.provider_request_id,acceptedC.requestId);assert.equal(planC.phase,'accepted')
  assert.equal((await jobs(c)).filter(job=>job.data.kind==='poll').length,0)
  record('C-before-kill',{command:commandC,...beforeC,plan:planC,redisPollJobs:0})
  await kill(task!,'task');task=undefined;gate.discard();task=start('task');await readyTask()
  await observe(async()=>fal.statusReads.includes(acceptedC.requestId),Boolean,'C actual stalled submit restores poll',120000)
  assert.equal(fal.submissions.filter(value=>value.generationId===c).length,1)
  const afterC=await facts(c);assert.equal(String(afterC.generation.created_at),String(beforeC.generation.created_at))
  assert.equal(afterC.generation.provider_request_id,acceptedC.requestId)
  record('C-recovered',{...afterC,statusReads:fal.statusReads.filter(value=>value===acceptedC.requestId).length})

  // B：提供商真实响应后、收据PG写入前，真实行锁和pg_blocking_pids证明准确窗口。
  const falB=fal.nextPost(), b=(await http<{ generation: { id: string } }>('/api/generations',generationBody(await upload()),201)).generation.id as string
  const acceptedB=await within(falB,'B provider request');assert.equal(acceptedB.generationId,b)
  lock=await harness.pool.connect();await lock.query('BEGIN');await lock.query('SELECT id FROM generations WHERE id=$1 FOR UPDATE',[b])
  const beforeB=await facts(b), blockerPid=(await lock.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;fal.releasePost()
  const blocked=await observe(async()=>(await harness.pool.query(`SELECT pid,wait_event_type,query,pg_blocking_pids(pid) AS blockers FROM pg_stat_activity
    WHERE application_name=$1 AND cardinality(pg_blocking_pids(pid))>0 AND query LIKE '%SELECT id FROM generations%FOR UPDATE%'`,[project])).rows,
    value=>value.length===1,'B provider response consumed and receipt blocked by actual generation row lock',15000)
  assert(blocked[0].blockers.includes(blockerPid));assert.equal((await plan(b)).request_id,null);assert.equal((await row(b)).provider_request_id,null)
  record('B-before-kill',{...beforeB,acceptedRequestId:acceptedB.requestId,pgBlocked:blocked,plan:await plan(b)})
  await kill(task!,'task');task=undefined;await lock.query('ROLLBACK');lock.release();lock=undefined
  task=start('task');await readyTask()
  // 明确重复运输仅验证未知结果不付费重发；不把手工重复消息冒称自动恢复。
  const duplicate=await queue.add('submit',{kind:'submit',generationId:b})
  await observe(()=>duplicate.getState(),value=>value==='completed','B duplicate submit safely resolves without paid POST',30000)
  assert.equal(fal.submissions.filter(value=>value.generationId===b).length,1)
  const afterB=await facts(b),planB=await plan(b)
  assert.equal(afterB.generation.provider_request_id,null);assert(['inflight','unknown'].includes(planB.phase))
  assert.equal(String(afterB.generation.created_at),String(beforeB.generation.created_at))
  record('B-safe-unknown',{...afterB,plan:planB,providerSubmitCount:1,requiresOperatorVerification:true})
  for(const id of[a,c,b])await facts(id)
  const accounts=(await harness.pool.query('SELECT u.id,u.credits,(SELECT COALESCE(SUM(remaining),0) FROM credit_grants g WHERE g.user_id=u.id) AS grants,(SELECT COALESCE(SUM(delta),0) FROM credit_ledger l WHERE l.user_id=u.id) AS ledger FROM users u')).rows
  for(const account of accounts){assert.equal(Number(account.credits),Number(account.grants));assert.equal(Number(account.credits),Number(account.ledger))}
  await stop(task!,'task');task=undefined;await stop(api!,'api');api=undefined
  if(fal.failures.length)throw new AggregateError(fal.failures,'Actual Fal fixture failed')
  record('pass',{accounts,providerSubmissions:fal.submissions.map(({bodyShaInput,...entry})=>({...entry,bodySha:createHash('sha256').update(bodyShaInput).digest('hex')}))})

} catch(error) {
  record('failure',{name:error instanceof Error?error.name:typeof error})
  failure = error; failed = true
} finally {
  const rollback = await Promise.allSettled(lock ? [lock.query('ROLLBACK')] : [])
  if(lock) lock.release()
  for (const child of children) if (child.exitCode === null && child.signalCode === null) { const exit = once(child, 'exit'); child.kill('SIGKILL'); await exit }
  // Redis 可能仍处于断连窗口；先终止观察连接，避免清理等待离线命令。
  client?.disconnect()
  const cleanup = [...rollback, ...await Promise.allSettled([queue?.close(), s3?.close(),fal.close(),gate?.close()])]
  cleanup.push(...await Promise.allSettled([redis?.stop(), pg?.close()]))
  for (const [pid, logs] of childLogs) {
    await writeFile(resolve(root, `${logs.kind}-${pid}.stdout.log`), logs.stdout, { mode: 0o600 })
    await writeFile(resolve(root, `${logs.kind}-${pid}.stderr.log`), logs.stderr, { mode: 0o600 })
  }
  process.off('SIGTERM', onSignal); process.off('SIGINT', onSignal)
  record('cleanup', { failures: cleanup.filter(result => result.status === 'rejected').length })
  await writeFile(resolve(root, 'observation.json'), JSON.stringify(events, null, 2))
  await writeFile(resolve('.tmp/faults/crash-windows-observation.json'),JSON.stringify({root,events},null,2))
  await writeFile(resolve('.tmp/faults/crash-windows-latest.json'), JSON.stringify({ root, controllerPid: process.pid, state: events.some(event => (event as {kind:string}).kind === 'failure') ? 'failed' : 'terminal', cleanupFailures: cleanup.filter(result => result.status === 'rejected').length }))
  const failures = cleanup.filter(result => result.status === 'rejected')
  if (failures.length) {
    const cleanupError = new AggregateError(failures.map(result => result.reason), 'Isolated cleanup failed')
    if (failed) console.error('故障实验的次生清理失败', cleanupError)
    else { failure = cleanupError; failed = true }
  }
}

if (failed) throw failure
