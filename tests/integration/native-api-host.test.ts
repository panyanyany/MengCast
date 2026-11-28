import { createServer } from 'node:net'
import { once } from 'node:events'
import { Pool,type PoolClient } from 'pg'
import { afterEach,expect,it,vi } from 'vitest'
import { openNativeApiHost } from '../../src/runtime/native-api-host'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { sha256Hex } from '../../src/server/util'
import { resourcesFixture } from './native-resources-fixture'
import { setupInitialSubmission } from './submission-initial-contract'
import { backupConnection } from './postgres-restore-harness'

afterEach(() => vi.restoreAllMocks())
/** 原生全应用使用真实隔离schema，不传D1兼容器；S3/Redis通过已接受socket观察fixture。 */
async function fixture() {
  const h = await setupInitialSubmission('postgres',false)
  let resources: Awaited<ReturnType<typeof resourcesFixture>>
  try { resources = await resourcesFixture() } catch (error) { await h.close(); throw error }
  const database = new URL(resources.configuration.databaseUrl)
  database.searchParams.set('options',`-c search_path=${h.schema!}`)
  const configuration = { ...resources.configuration,databaseUrl: database.toString(),listen: { host: '127.0.0.1',port: 0 } }
  const errors: unknown[] = []
  const input = { dump: { connection: backupConnection(),schema: h.schema! },onHttpError(error: unknown) { errors.push(error) } }
  return { ...resources,h,configuration,input,errors,
    async close() { try { await resources.close() } finally { await h.close() } } }
}
async function released(f: Awaited<ReturnType<typeof fixture>>) {
  await vi.waitFor(async () => {
    expect(await f.pids()).toEqual([])
    expect(f.redisSockets.size).toBe(0); expect(f.httpSockets.size).toBe(0)
  })
}
it('真实TCP完整应用health/session/CORS；PG阻塞在途会话后close先drain再释放池，重复close同Promise',async () => {
  const f = await fixture()
  let host: Awaited<ReturnType<typeof openNativeApiHost>> | undefined
  let lock: PoolClient | undefined
  try {
    await createPostgresSessionStore(f.h.pool!).create({ id: await sha256Hex('host-owner'),userId: 'owner',
      expiresAt: '2099',createdAt: '2035',ip: null,userAgent: null })
    host = await openNativeApiHost(f.configuration,f.input)
    const origin = `http://127.0.0.1:${host.port}`
    const init = { headers: { origin: 'http://localhost:3000',cookie: 'sid=host-owner',
      'cf-connecting-ip': '203.0.113.99','x-real-ip': '203.0.113.99' } }
    const health = await fetch(origin+'/api/health',init)
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ ok: true,live: true,dependencies: { database: 'ready',redis: 'ready' } })
    const me = await fetch(origin+'/api/me',init)
    expect(me.status).toBe(200)
    expect(me.headers.get('access-control-allow-origin')).toBe('http://localhost:3000')
    expect(await me.json()).toMatchObject({ user: { id: 'owner',credits: 10 },config: { devLogin: true,paymentProvider: 'mock' } })
    expect((await fetch(origin+'/api/admin/stats',init)).status).toBe(403)
    expect(f.requests.some(url => url.searchParams.get('prefix') === 'uploads/' && url.searchParams.get('max-keys') === '90')).toBe(true)
    lock = await f.h.pool!.connect(); await lock.query('BEGIN'); await lock.query('LOCK TABLE users IN ACCESS EXCLUSIVE MODE')
    const pending = fetch(origin+'/api/me',init)
    // 指定application_name与真实blocking PID，不能用发起fetch或sleep推断在途请求已进入DB。
    await vi.waitFor(async () => {
      const rows = await f.h.pool!.query<{ pid: number }>(`SELECT pid FROM pg_stat_activity
        WHERE application_name=$1 AND cardinality(pg_blocking_pids(pid))>0`,[f.configuration.project])
      expect(rows.rows).toHaveLength(1)
    })
    let settled = false
    const closing = host.close(); expect(host.close()).toBe(closing)
    void closing.then(() => { settled = true })
    expect(settled).toBe(false); expect((await f.pids()).length).toBeGreaterThan(0)
    await lock.query('COMMIT'); lock.release(); lock = undefined
    const response = await pending; expect(response.status).toBe(200); await response.arrayBuffer()
    await closing; await released(f)
    await expect(fetch(origin+'/api/health')).rejects.toThrow()
    expect(f.errors).toEqual([])
  } finally {
    try { if (lock) { try { await lock.query('ROLLBACK') } finally { lock.release() } } }
    finally { try { await host?.close() } finally { await f.close() } }
  }
},20000)
it('实际监听EADDRINUSE保原Error/stack，已探测PG/Redis/S3全部释放且不关闭其它监听',async () => {
  const f = await fixture(), occupied = createServer()
  occupied.listen(0,'127.0.0.1'); await once(occupied,'listening')
  const address = occupied.address(); if (!address || typeof address === 'string') throw new Error('Missing occupied port')
  try {
    let failure: unknown
    try { await openNativeApiHost({ ...f.configuration,listen: { host: '127.0.0.1',port: address.port } },f.input) }
    catch (error) { failure = error }
    expect(failure).toMatchObject({ code: 'EADDRINUSE' }); expect(failure).toBeInstanceOf(Error)
    expect(failure instanceof Error ? failure.stack : undefined).toBeTruthy()
    expect(occupied.listening).toBe(true); expect(f.requests).toHaveLength(1)
    await released(f)
  } finally { try { await new Promise<void>(resolve => occupied.close(() => resolve())) } finally { await f.close() } }
},15000)
it('真实idle PG后台连接终止触宿主fatal并自动停HTTP/清资源，保driver同对象而不触无人error crash',async () => {
  const f = await fixture()
  let host: Awaited<ReturnType<typeof openNativeApiHost>> | undefined, observed: unknown
  const emit = Pool.prototype.emit
  vi.spyOn(Pool.prototype,'emit').mockImplementation(function (this: Pool,...args: Parameters<typeof emit>) {
    if (args[0] === 'error' && args[1] instanceof Error && 'code' in args[1] && args[1].code === '57P01') observed = args[1]
    return Reflect.apply(emit,this,args)
  })
  try {
    host = await openNativeApiHost(f.configuration,f.input)
    const pids = await f.pids(); expect(pids).toHaveLength(1)
    expect((await f.h.pool!.query<{ terminated: boolean }>('SELECT pg_terminate_backend($1) AS terminated',[pids[0]])).rows)
      .toEqual([{ terminated: true }])
    const fatal = await host.fatal
    expect(fatal.error).toBe(observed); expect(fatal.error).toBeInstanceOf(Error)
    expect(fatal.error).toMatchObject({ code: '57P01' }); expect(fatal.cleanupError).toBeUndefined()
    expect(fatal.error instanceof Error ? fatal.error.stack : undefined).toBeTruthy()
    await released(f)
    await expect(fetch(`http://127.0.0.1:${host.port}/api/health`)).rejects.toThrow()
    await host.close()
  } finally { try { await host?.close() } finally { await f.close() } }
},15000)
