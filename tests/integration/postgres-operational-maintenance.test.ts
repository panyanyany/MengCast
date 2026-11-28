import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { integrationTargets } from '../../vitest.integration.config'
import { createPostgresOperationalMaintenance } from '../../src/server/platform/postgres-operational-maintenance'
import { createApiRedis } from '../../src/server/platform/redis-api'
import { redisCachePrefix } from '../../src/server/platform/redis-cache'
import { createBusinessHarness } from './business-harness'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'

const now = Date.parse('2035-06-02T12:00:00.000Z'), bucket = '2035-06-02T12'
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })
/** 外发只准三个精确合成endpoint→本测试HTTP origin，不放行任意localhost或外网。 */
async function fixture() {
  const h = await createBusinessHarness('postgres'), redisUrl = integrationTargets(process.env).redisUrl
  const a = createApiRedis(redisUrl), b = createApiRedis(redisUrl), project = `ops:${randomUUID()}`
  const calls: { path: string; method: string; auth: string | undefined; body: string }[] = []
  let chatFails = false, badBalance = false
  const server = createServer(async (request,response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const path = request.url ?? ''
    calls.push({ path, method: request.method ?? '', auth: request.headers.authorization, body: Buffer.concat(chunks).toString() })
    response.setHeader('content-type','application/json')
    if (path === '/mail') { response.end(JSON.stringify({ id: `mail-${calls.length}` })); return }
    if (path === '/chat') { response.statusCode = chatFails ? 503 : 200; response.end('{}'); return }
    if (path === '/balance') { response.end(badBalance ? '{' : '{"credits":{"current_balance":9,"currency":"USD"}}'); return }
    response.writeHead(404); response.end('{}')
  })
  try {
    await h.seed({ userId: 'owner', orderId: 'order', generationId: 'job' })
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now)
    server.listen(0,'127.0.0.1'); await once(server,'listening')
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing transport port')
    const origin = `http://127.0.0.1:${address.port}`, actual = globalThis.fetch
    const endpoints = new Map([['https://api.resend.com/emails','/mail'], ['https://hooks.example.test/alert','/chat'],
      ['https://api.fal.ai/v1/account/billing?expand=credits','/balance']])
    vi.stubGlobal('fetch', (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input), path = endpoints.get(url)
      if (!path) throw new Error('Unregistered operational HTTP request')
      return actual(origin + path, init)
    })
    const configuration = { email: { siteUrl: 'https://fixture.example', from: 'from@example.test', resendApiKey: 'synthetic-resend' },
      adminEmails: 'a@example.com,b@example.com', chatWebhookUrl: 'https://hooks.example.test/alert',
      video: { APP_ENV: 'development', VIDEO_PROVIDER: 'fal', FAL_KEY: 'synthetic-fal' } }
    const make = (redis = a) => createPostgresOperationalMaintenance(h.pool!,redis,project,configuration)
    const markers = ['job_backlog','provider_balance'].map(kind => redisCachePrefix(project,'alerts')
      + Buffer.from(`alert_chat:${kind}:${bucket}`).toString('base64url'))
    return { h, a, b, configuration, make, calls, markers, project,
      chatFails(value: boolean) { chatFails = value }, badBalance(value: boolean) { badBalance = value },
      async snapshot(): Promise<Record<string,Record<string,unknown>[]>> { return { ...await recoveryStoreSnapshot(h),
        email_outbox: await h.database.query('SELECT * FROM email_outbox ORDER BY dedupe_key'),
        generation_submissions: await h.database.query('SELECT * FROM generation_submissions ORDER BY generation_id,stage'),
        generation_scene_files: await h.database.query('SELECT * FROM generation_scene_files ORDER BY generation_id') } },
      async close() {
        try { await a.run(client => client.del(...markers)) }
        finally {
          const closed = new Promise<void>(resolve => server.close(() => resolve())); server.closeAllConnections()
          try { await closed } finally { try { await Promise.all([a.close(),b.close()]) } finally { await h.close() } }
        }
      } }
  } catch (error) {
    server.closeAllConnections(); server.close()
    try {
      try { await Promise.all([a.close(),b.close()]) } finally { await h.close() }
    } catch (cleanupError) { throw new AggregateError([error,cleanupError], 'Operational fixture setup and cleanup failed', { cause: cleanupError }) }
    throw error
  }
}
it('真实PG指标/ResendHTTP/原子Redis双连接：同桶健康重叠仅四邮件/两聊天，余额沿整点分钟规则', async () => {
  const f = await fixture(); vi.spyOn(console,'error').mockImplementation(() => {})
  try {
    const before = await f.snapshot(), hosts = [f.make(), f.make(f.b)]
    expect(Object.keys(before)).toHaveLength(19)
    const results = await Promise.all(hosts.map(host => host.healthCheck({ now })))
    for (const result of results) {
      expect(result.bucket).toBe(bucket)
      expect(result.alerts).toEqual([{ kind: 'provider_balance', count: 1, total: null, windowMinutes: 60, detail: 'fal 余额 9.00 USD' },
        { kind: 'job_backlog', count: 1, total: null, windowMinutes: 30, detail: null }])
    }
    expect(f.calls.filter(c => c.path === '/balance')).toHaveLength(2)
    expect(f.calls.filter(c => c.path === '/balance').every(c => c.method === 'GET' && c.auth === 'Key synthetic-fal')).toBe(true)
    expect(f.calls.filter(c => c.path === '/mail')).toHaveLength(4)
    expect(f.calls.filter(c => c.path === '/mail').every(c => c.auth === 'Bearer synthetic-resend')).toBe(true)
    expect(f.calls.filter(c => c.path === '/chat')).toHaveLength(2)
    const after = await f.snapshot()
    for (const table of Object.keys(before).filter(k => k !== 'email_outbox')) expect(after[table]).toEqual(before[table])
    expect(after.email_outbox.map(row => [row.dedupe_key,row.template,row.status,row.attempts,row.locale])).toEqual([
      [`admin_alert:job_backlog:${bucket}:a@example.com`,'admin_alert','sent',1,'zh'],
      [`admin_alert:job_backlog:${bucket}:b@example.com`,'admin_alert','sent',1,'zh'],
      [`admin_alert:provider_balance:${bucket}:a@example.com`,'admin_alert','sent',1,'zh'],
      [`admin_alert:provider_balance:${bucket}:b@example.com`,'admin_alert','sent',1,'zh'] ])
    for (const key of f.markers) { const ttl = await f.a.run(client => client.pttl(key)); expect(ttl).toBeGreaterThan(0); expect(ttl).toBeLessThanOrEqual(25_200_000) }
    const count = f.calls.length; await hosts[0]!.healthCheck({ now: now + 600_000 })
    expect(f.calls).toHaveLength(count); expect(await f.snapshot()).toEqual(after)
  } finally { await f.close() }
})
it('举报12h边界/nullable来源实际提醒入箱推进；真实邮件维护复用且不触其它19表责任', async () => {
  const f = await fixture()
  try {
    for (const [id,due] of [['overdue',new Date(now).toISOString()], ['soon',new Date(now+43_200_000).toISOString()],
      ['future',new Date(now+43_200_001).toISOString()]]) await f.h.database.execute(`INSERT INTO takedown_requests
        (id,reporter_name,reporter_email,content_ref,generation_id,reason,due_at,created_at)
        VALUES ($1,'Reporter','reporter@example.test','content',NULL,'other',$2,$3)`, [id,due,new Date(now).toISOString()])
    const before = await f.snapshot(), host = f.make()
    expect(await host.remindTakedown({ now })).toEqual({ reminded: 2 })
    const after = await f.snapshot()
    for (const table of Object.keys(before).filter(k => !['takedown_requests','email_outbox'].includes(k))) expect(after[table]).toEqual(before[table])
    expect(after.takedown_requests).toEqual(before.takedown_requests.map(row => row.id === 'future' ? row
      : { ...row, reminder_stage: row.id === 'overdue' ? 2 : 1 }))
    expect(after.email_outbox.map(row => [row.dedupe_key,row.status,row.attempts])).toEqual([
      ['admin_takedown:overdue:overdue:a@example.com','sent',1], ['admin_takedown:overdue:overdue:b@example.com','sent',1],
      ['admin_takedown:soon:due_soon:a@example.com','sent',1], ['admin_takedown:soon:due_soon:b@example.com','sent',1] ])
    expect(f.calls.filter(c => c.path === '/mail')).toHaveLength(4)
    expect(f.calls.some(c => c.path !== '/mail')).toBe(false)
    expect(await host.remindTakedown({ now, takedownId: "soon' OR 1=1 --" })).toEqual({ reminded: 0 })
    await host.runNotifications(); expect(await f.snapshot()).toEqual(after)
  } finally { await f.close() }
})
it('聊天实际503保本桶领取不重发；余额坏JSON沿既有日志隔离而指标继续，不补兜底', async () => {
  const f = await fixture(), logged = vi.spyOn(console,'error').mockImplementation(() => {})
  try {
    f.chatFails(true); f.badBalance(true)
    const first = await f.make().healthCheck({ now })
    expect(first.alerts.map(a => a.kind)).toEqual(['job_backlog'])
    expect(f.calls.filter(c => c.path === '/chat')).toHaveLength(1)
    expect(logged.mock.calls.some(c => c[0] === '[alert] provider balance check failed')).toBe(true)
    expect(logged.mock.calls.some(c => c[0] === '[alert] chat notify failed' && c[2] === 'chat webhook (generic) HTTP 503')).toBe(true)
    const after = await f.snapshot(); await f.make(f.b).healthCheck({ now })
    expect(f.calls.filter(c => c.path === '/chat')).toHaveLength(1)
    expect(await f.snapshot()).toEqual(after)
    expect(after.email_outbox.map(row => row.status)).toEqual(['sent','sent'])
  } finally { await f.close() }
})
