import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { integrationTargets } from '../../vitest.integration.config'
import { dailyBackupStateKey, runDailyPostgresBackup } from '../../src/server/platform/postgres-daily-backup'
import { createPostgresOperationalMaintenance } from '../../src/server/platform/postgres-operational-maintenance'
import { createApiRedis } from '../../src/server/platform/redis-api'
import { redisCachePrefix } from '../../src/server/platform/redis-cache'
import { createBusinessHarness } from './business-harness'
import { createAccountS3Fixture } from './native-account-s3-fixture'
import { backupConnection, createRestoreHarness } from './postgres-restore-harness'

const day = '2035-06-02', now = new Date(`${day}T12:00:00.000Z`), objectKey = `backups/postgres/${day}.sql.gz`
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })
/** 只让真实Resend与聊天协议到本fixture的两个精确路径，S3使用自身SDK端点。 */
async function fixture() {
  const h = await createBusinessHarness('postgres')
  let s3: Awaited<ReturnType<typeof createAccountS3Fixture>>
  try { s3 = await createAccountS3Fixture() } catch (error) { await h.close(); throw error }
  const a = createApiRedis(integrationTargets(process.env).redisUrl), b = createApiRedis(integrationTargets(process.env).redisUrl)
  const project = `daily:${randomUUID()}`, mail: string[] = [], chat: string[] = []
  const server = createServer(async (request,response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = Buffer.concat(chunks).toString()
    if (request.url === '/mail') { mail.push(body); response.setHeader('content-type','application/json'); response.end('{"id":"fixture"}'); return }
    if (request.url === '/chat') { chat.push(body); response.end('{}'); return }
    response.writeHead(404); response.end()
  })
  const days = [day,'2035-06-03']
  const markers = days.flatMap(value => [dailyBackupStateKey(project,value), redisCachePrefix(project,'alerts')
    + Buffer.from(`alert_chat:backup_failed:${value}T12`).toString('base64url')])
  try {
    await h.seed({ userId: 'owner', orderId: 'order', generationId: 'job' })
    server.listen(0,'127.0.0.1'); await once(server,'listening')
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing alert transport address')
    const actual = globalThis.fetch, origin = `http://127.0.0.1:${address.port}`
    vi.stubGlobal('fetch', (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input)
      const path = url === 'https://api.resend.com/emails' ? '/mail' : url === 'https://hooks.example.test/backup' ? '/chat' : null
      if (!path) throw new Error('Unregistered backup HTTP request')
      return actual(origin + path,init)
    })
    const make = (redis = a) => {
      const ops = createPostgresOperationalMaintenance(h.pool!,redis,project,{
        email: { siteUrl: 'https://fixture.example', from: 'from@example.test', resendApiKey: 'synthetic-resend' },
        adminEmails: 'admin@example.com', chatWebhookUrl: 'https://hooks.example.test/backup',
        video: { APP_ENV: 'development', VIDEO_PROVIDER: 'mock' },
      })
      return { pool: h.pool!, schema: h.schema!, connection: backupConnection(), storage: s3.storage,
        redis, project, health: ops.health }
    }
    return { h, s3, a, b, make, mail, chat, project, state: dailyBackupStateKey(project,day),
      async close() {
        try { await a.run(client => client.del(...markers)) }
        finally {
          const closed = new Promise<void>(resolve => server.close(() => resolve())); server.closeAllConnections()
          try { await closed } finally {
            try { await s3.close() } finally { try { await Promise.all([a.close(),b.close()]) } finally { await h.close() } }
          }
        }
      } }
  } catch (error) {
    server.closeAllConnections(); server.close()
    try { try { await s3.close() } finally { try { await Promise.all([a.close(),b.close()]) } finally { await h.close() } } }
    catch (cleanupError) { throw new AggregateError([error,cleanupError], 'Daily backup fixture setup and cleanup failed', { cause: cleanupError }) }
    throw error
  }
}
it('实际pg_dump→S3SDK PUT→独立库恢复；当天HEAD命中不再消耗预算或发布，跨日可再备份', async () => {
  const f = await fixture()
  let restore: Awaited<ReturnType<typeof createRestoreHarness>>
  try { restore = await createRestoreHarness() } catch (error) { await f.close(); throw error }
  try {
    const summary = await runDailyPostgresBackup(f.make(),now)
    expect(summary).toMatchObject({ key: objectKey, deleted: [] })
    const gzip = f.s3.objects.get(objectKey)!
    expect(summary!.bytes).toBe(gzip.length)
    const restored = await restore.restore(gzip)
    expect((await restored.query(`SELECT id,email FROM "${f.h.schema!}".users`)).rows).toEqual([{ id: 'owner', email: 'owner@example.com' }])
    expect((await restored.query(`SELECT COUNT(*)::int AS n FROM "${f.h.schema!}".sessions`)).rows).toEqual([{ n: 0 }])
    const count = f.s3.requests.filter(r => r.method === 'PUT').length
    expect(await runDailyPostgresBackup(f.make(f.b),now)).toBeNull()
    expect(f.s3.requests.filter(r => r.method === 'PUT')).toHaveLength(count)
    expect(await f.a.run(client => client.hget(f.state,'attempts'))).toBe('1')
    expect(f.mail).toEqual([]); expect(f.chat).toEqual([])
    expect(await runDailyPostgresBackup(f.make(),new Date('2035-06-03T12:00:00.000Z'))).toMatchObject({ key: 'backups/postgres/2035-06-03.sql.gz' })
  } finally { try { await restore.close() } finally { await f.close() } }
}, 30_000)
it('两Redis连接四次实际并发失败最多三次dump PUT；原SDK对象/stack逐次抛，第三失败唯一真实告警', async () => {
  const f = await fixture(); vi.spyOn(console,'error').mockImplementation(() => {})
  try {
    f.s3.failMethod('PUT')
    const results = await Promise.allSettled([f.make(),f.make(f.b),f.make(),f.make(f.b)].map(deps => runDailyPostgresBackup(deps,now)))
    const rejected = results.filter(r => r.status === 'rejected')
    expect(rejected).toHaveLength(3)
    expect(f.s3.errors).toHaveLength(3)
    for (const result of rejected) {
      const observation = f.s3.errors.find(item => item.error === result.reason)
      expect(observation).toBeDefined(); expect(result.reason).toBeInstanceOf(Error)
      if (!(result.reason instanceof Error)) throw new Error('Missing original SDK Error')
      expect(result.reason.stack).toBe(observation!.stack)
    }
    expect(f.s3.requests.filter(r => r.method === 'PUT')).toHaveLength(3)
    expect(f.s3.objects.has(objectKey)).toBe(false)
    expect(await f.a.run(client => client.hget(f.state,'attempts'))).toBe('3')
    const ttl = await f.a.run(client => client.pttl(f.state)); expect(ttl).toBeGreaterThan(0); expect(ttl).toBeLessThanOrEqual(172800000)
    expect(f.mail).toHaveLength(1); expect(f.chat).toHaveLength(1)
    const outbox = await f.h.database.query('SELECT dedupe_key,template,status,attempts,params FROM email_outbox')
    expect(outbox).toEqual([{ dedupe_key: `admin_alert:backup_failed:${day}:admin@example.com`, template: 'admin_alert', status: 'sent', attempts: 1,
      params: JSON.stringify({ kind: 'backup_failed', count: 3, total: null, windowMinutes: 1440, detail: 'fixture failure' }) }])
    expect(await runDailyPostgresBackup(f.make(),now)).toBeNull()
    expect(f.mail).toHaveLength(1); expect(f.chat).toHaveLength(1)
    expect(f.s3.requests.filter(r => r.method === 'PUT')).toHaveLength(3)
  } finally { await f.close() }
}, 30_000)
it('第三失败先持久事实：真实发件箱表缺失仍保SDK原错，修表后新实例只补告警不做第四次dump', async () => {
  const f = await fixture(); vi.spyOn(console,'error').mockImplementation(() => {})
  try {
    f.s3.failMethod('PUT')
    await f.a.run(client => client.hset(f.state,'attempts','2'))
    await f.h.database.execute('ALTER TABLE email_outbox RENAME TO unavailable_outbox')
    let failure: unknown
    try { await runDailyPostgresBackup(f.make(),now) } catch (error) { failure = error }
    expect(failure).toBe(f.s3.errors[0]!.error)
    expect(await f.a.run(client => client.hget(f.state,'failure'))).toBe('fixture failure')
    expect(f.mail).toEqual([]); expect(f.chat).toEqual([])
    await f.h.database.execute('ALTER TABLE unavailable_outbox RENAME TO email_outbox')
    expect(await runDailyPostgresBackup(f.make(f.b),now)).toBeNull()
    expect(f.s3.requests.filter(r => r.method === 'PUT')).toHaveLength(1)
    expect(f.mail).toHaveLength(1); expect(f.chat).toHaveLength(1)
  } finally { await f.close() }
}, 30_000)
it('HEAD未知错、损坏Redis预算、真实pg_dump失败都不能伪报成功；仅404缺失允许尝试', async () => {
  const f = await fixture(); vi.spyOn(console,'error').mockImplementation(() => {})
  try {
    const deps = f.make(), original = new Error('HEAD boundary failed'), stack = original.stack
    await expect(runDailyPostgresBackup({ ...deps, storage: { ...deps.storage, async head() { throw original } } },now)).rejects.toBe(original)
    expect(original.stack).toBe(stack); expect(await f.a.run(client => client.exists(f.state))).toBe(0)
    await f.a.run(client => client.hset(f.state,'attempts','broken'))
    await expect(runDailyPostgresBackup(deps,now)).rejects.toThrow('Invalid backup attempts')
    expect(await f.a.run(client => client.hget(f.state,'attempts'))).toBe('broken')
    await f.a.run(client => client.del(f.state))
    await expect(runDailyPostgresBackup({ ...deps, schema: 'missing_daily_backup_schema' },now)).rejects.toThrow('PostgreSQL dump failed')
    expect(await f.a.run(client => client.hget(f.state,'attempts'))).toBe('1')
    expect(f.s3.requests.filter(r => r.method === 'PUT')).toEqual([])
    expect(f.mail).toEqual([]); expect(f.chat).toEqual([])
  } finally { await f.close() }
}, 30_000)
it('真实PG除零原样抛出，终次告警和Redis仅写安全诊断', async () => {
  const f = await fixture(); vi.spyOn(console,'error').mockImplementation(() => {})
  let original: unknown, stack: string | undefined
  try {
    const deps = f.make(), before = await f.h.read({ userId: 'owner', orderId: 'order', generationId: 'job' })
    await f.a.run(client => client.hset(f.state,'attempts','2'))
    const pool = { async connect() {
      const client = await f.h.pool!.connect()
      return new Proxy(client, { get(target,key) {
        if (key === 'query') return async (sql: string, parameters?: unknown[]) => {
          if (sql.includes('pg_export_snapshot')) {
            try { await target.query('SELECT 1/0') }
            catch (error) { original = error; stack = error instanceof Error ? error.stack : undefined; throw error }
          }
          return target.query(sql,parameters)
        }
        const value = Reflect.get(target,key)
        return typeof value === 'function' ? value.bind(target) : value
      } })
    } }
    let failure: unknown
    try { await runDailyPostgresBackup({ ...deps,pool },now) } catch (error) { failure = error }
    expect(original).toBeInstanceOf(Error); expect(failure).toBe(original)
    if (!(failure instanceof Error)) throw new Error('Missing original driver Error')
    expect(failure.stack).toBe(stack)
    expect(await f.h.read({ userId: 'owner', orderId: 'order', generationId: 'job' })).toEqual(before)
    expect(await f.a.run(client => client.hget(f.state,'attempts'))).toBe('3')
    expect(f.s3.requests.filter(r => r.method === 'PUT')).toEqual([])
    expect(await f.a.run(client => client.hget(f.state,'failure'))).toMatch(/^PostgreSQL query failed \(22012, /)
    expect(f.mail).toHaveLength(1); expect(f.chat).toHaveLength(1)
    const alerts = await f.h.database.query('SELECT params FROM email_outbox')
    expect(JSON.stringify(alerts)).toContain('22012')
    expect(JSON.stringify(alerts)).not.toContain('division by zero')
  } finally { await f.close() }
}, 30_000)
