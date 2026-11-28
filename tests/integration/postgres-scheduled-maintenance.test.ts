import { createServer } from 'node:http'
import { once } from 'node:events'
import { gunzipSync } from 'node:zlib'
import { afterEach,expect,it,vi } from 'vitest'
import { createPostgresScheduledMaintenance } from '../../src/server/platform/postgres-scheduled-maintenance'
import { createPostgresMediaCleanupReportStore } from '../../src/server/platform/database/postgres-media-cleanup-report-store'
import { dailyBackupStateKey } from '../../src/server/platform/postgres-daily-backup'
import { redisCachePrefix } from '../../src/server/platform/redis-cache'
import type { VideoJobMessage } from '../../src/server/types'
import { clock,setupDevMaintenance } from './postgres-dev-maintenance-fixture'
import { backupConnection,createRestoreHarness } from './postgres-restore-harness'

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })
const backupKey = 'backups/postgres/2035-06-02.sql.gz'
/** 沿现十动作真实fixture，额外只种历史候选；队列边界明确controlled，不冒BullMQ宿主。 */
async function fixture() {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(clock)
  const f = await setupDevMaintenance(), calls: string[] = [], chats: string[] = [], messages: VideoJobMessage[] = []
  const server = createServer(async (request,response) => {
    let body = ''; for await (const chunk of request) body += String(chunk)
    const path = request.url ?? ''; calls.push(path); response.setHeader('content-type','application/json')
    if (path === '/mail') { response.end('{"id":"scheduled-mail"}'); return }
    if (path === '/chat') { chats.push(JSON.parse(body).text); response.end('{}'); return }
    if (path === '/balance') { response.end('{"credits":{"current_balance":99,"currency":"USD"}}'); return }
    response.writeHead(404); response.end('{}')
  })
  const markers = [dailyBackupStateKey(f.project,'2035-06-02'),redisCachePrefix(f.project,'alerts')
    + Buffer.from('alert_chat:job_backlog:2035-06-02T12').toString('base64url')]
  async function close() {
    try { await f.redis.run(client => client.del(...markers)) } finally {
      const closed = new Promise<void>(resolve => server.close(() => resolve())); server.closeAllConnections()
      try { await closed } finally { await f.close() }
    }
  }
  try {
    await f.h.database.execute(`UPDATE generations SET status='queued',attempts=0,provider_request_id=NULL,
      created_at='2035-06-02T11:20:00.000Z',updated_at='2035-06-02T11:54:00.000Z' WHERE id='generation'`)
    await f.h.database.execute(`UPDATE generations SET provider='fal',provider_request_id=NULL,provider_meta=NULL,
      created_at='2035-06-02T11:20:00.000Z',updated_at='2035-06-02T11:54:00.000Z' WHERE id='other-generation'`)
    await f.h.database.execute("UPDATE credit_grants SET expires_at='2035-06-02T11:59:59.000Z' WHERE user_id='owner' AND source='purchase' AND amount=3")
    await f.h.database.execute(`INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,status,created_at,updated_at)
      VALUES ('cancel','owner','mock','starter',10,100,'USD','pending','2035-05-01','2035-05-01')`)
    await f.h.database.execute(`INSERT INTO sessions(id,user_id,expires_at,created_at) VALUES ('expired-session','owner','2035-06-01','2035-05-01')`)
    await f.s3.storage.put('outputs/orphan.mp4',new Response('orphan').body!,'video/mp4')
    await f.h.database.execute(`INSERT INTO takedown_requests(id,reporter_name,reporter_email,content_ref,reason,generation_id,due_at,created_at)
      VALUES ('resolve','Reporter','reporter@example.test','ref','other',NULL,'2035-07-02','2035-06-02')`)
    expect((await createPostgresMediaCleanupReportStore(f.h.pool!).reserveReport({ reportId: 'resolve',action: 'reject',
      generationId: null,adminId: 'owner',note: 'historical reject',now: '2035-06-02T11:00:00.000Z' })).kind).toBe('reserved')
    server.listen(0,'127.0.0.1'); await once(server,'listening')
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing scheduled HTTP port')
    const actual = globalThis.fetch, origin = `http://127.0.0.1:${address.port}`
    const endpoints = new Map([['https://api.resend.com/emails','/mail'],['https://hooks.example.test/scheduled','/chat'],
      ['https://api.fal.ai/v1/account/billing?expand=credits','/balance']])
    vi.stubGlobal('fetch',(input: Parameters<typeof fetch>[0],init?: RequestInit) => {
      const path = endpoints.get(input instanceof Request ? input.url : String(input))
      if (!path) throw new Error('Unregistered scheduled HTTP request')
      return actual(origin+path,init)
    })
    const make = () => createPostgresScheduledMaintenance({ pool: f.h.pool!,redis: f.redis,storage: f.s3.storage,
      queue: { async enqueue(message) { messages.push(message) } } },f.services,{
      project: f.project,email: { siteUrl: 'https://fixture.example',from: 'from@example.test',resendApiKey: 'synthetic' },
      adminEmails: 'admin@example.com',chatWebhookUrl: 'https://hooks.example.test/scheduled',
      video: { APP_ENV: 'development',VIDEO_PROVIDER: 'fal',FAL_KEY: 'synthetic' },
      dump: { connection: backupConnection(),schema: f.h.schema! } })
    return { ...f,make,calls,chats,messages,close }
  } catch (error) {
    try { await close() } catch (cleanupError) { throw new AggregateError([error,cleanupError],'Scheduled setup failed',{ cause: cleanupError }) }
    throw error
  }
}
/** 独立断言并行责任，不把备份与主链之间未存在的先后顺序写进期望。 */
async function assertIndependent(f: Awaited<ReturnType<typeof fixture>>, paid = false) {
  const after = await f.snapshot()
  expect(Object.keys(after)).toHaveLength(19)
  expect(f.s3.objects.has('uploads/owner/expired')).toBe(false)
  expect(f.s3.objects.has('outputs/orphan.mp4')).toBe(false)
  expect(after.uploads.find(row => row.id === 'expired')?.expired_at).toBe(new Date(clock).toISOString())
  expect(after.takedown_requests.find(row => row.id === 'resolve')?.status).toBe('rejected')
  expect(after.takedown_requests.find(row => row.id === 'report')?.reminder_stage).toBe(2)
  expect(after.media_cleanup_operations.find(row => row.id === 'report:resolve')?.status).toBe('completed')
  expect(after.admin_audit.filter(row => row.action === 'takedown.rejected')).toHaveLength(1)
  expect(after.email_outbox.some(row => row.dedupe_key === 'takedown_resolved:resolve')).toBe(true)
  expect(after.email_outbox.some(row => row.dedupe_key === 'admin_takedown:report:overdue:admin@example.com')).toBe(true)
  expect(f.calls.filter(path => path === '/balance')).toHaveLength(1)
  // 成功对账另发一次付款通知；不能把两类真实消息误当重复告警。
  expect(f.calls.filter(path => path === '/chat')).toHaveLength(paid ? 2 : 1)
  expect(f.chats.filter(text => text.includes('lookup'))).toHaveLength(paid ? 1 : 0)
  expect(f.calls.filter(path => path === '/mail').length).toBeGreaterThan(0)
  expect(after.media_gc_state).toHaveLength(2)
  expect(after.media_gc_state.every(row => Number(row.revision) === 1)).toBe(true)
  return after
}
it('一轮真实七责任：串行恢复/清理/补月/对账，并行媒体/通知/健康/每日dump/举报恢复；新实例重放不重复账务',async () => {
  const f = await fixture(), diagnostic = vi.spyOn(console,'error').mockImplementation(() => {})
  try {
    const before = await f.snapshot(); await f.make().run(clock)
    const after = await assertIndependent(f,true)
    expect(f.messages).toEqual([{ kind: 'submit',generationId: 'generation' }])
    expect(diagnostic.mock.calls.some(call => call[0] === 'provider submission outcome unknown')).toBe(true)
    expect(after.generations).toEqual(before.generations)
    expect(await f.h.read({ userId: 'owner',orderId: 'lookup',generationId: 'generation' }))
      .toEqual({ balance: 30,ledger: 30,grants: 30,order: 'paid',generation: 'queued' })
    expect(after.orders.find(row => row.id === 'cancel')?.status).toBe('canceled')
    expect(after.subscriptions.find(row => row.id === 'sub')?.grants_done).toBe(2)
    expect(after.sessions.some(row => row.id === 'expired-session')).toBe(false)
    expect(after.users.find(row => row.id === 'other')).toEqual(before.users.find(row => row.id === 'other'))
    const gzip = f.s3.objects.get(backupKey)!; expect(gunzipSync(gzip).length).toBeGreaterThan(0)
    const restore = await createRestoreHarness()
    try {
      const db = await restore.restore(gzip)
      expect((await db.query(`SELECT COUNT(*)::int AS n FROM "${f.h.schema!}".users`)).rows).toEqual([{ n: 2 }])
      expect((await db.query(`SELECT COUNT(*)::int AS n FROM "${f.h.schema!}".sessions`)).rows).toEqual([{ n: 0 }])
    } finally { await restore.close() }
    const puts = f.s3.requests.filter(row => row.method === 'PUT' && row.key === backupKey).length
    await f.make().run(clock)
    const replay = await f.snapshot()
    for (const table of Object.keys(after).filter(key => key !== 'media_gc_state')) expect(replay[table]).toEqual(after[table])
    expect(replay.media_gc_state.every(row => Number(row.revision) === 2)).toBe(true)
    expect(f.s3.requests.filter(row => row.method === 'PUT' && row.key === backupKey)).toHaveLength(puts)
  } finally { await f.close() }
},60000)
for (const failBackup of [false,true]) it(`主链真实PG尾CHECK整退且其余责任继续，SDK并行失败=${failBackup}保原Error`,async () => {
  const f = await fixture(); vi.spyOn(console,'error').mockImplementation(() => {})
  try {
    await f.h.database.execute("ALTER TABLE orders ADD CONSTRAINT scheduled_cancel_tail CHECK(status<>'canceled')")
    if (failBackup) f.s3.failMethod('PUT')
    let failure: unknown
    try { await f.make().run(clock) } catch (error) { failure = error }
    const errors = failure instanceof AggregateError ? failure.errors : [failure]
    expect(errors).toHaveLength(failBackup ? 2 : 1)
    expect(errors[0]).toMatchObject({ code: '23514',constraint: 'scheduled_cancel_tail' })
    expect(errors[0]).toBeInstanceOf(Error); expect(errors[0].stack).toBeTruthy()
    if (failBackup) {
      expect(failure).toBeInstanceOf(AggregateError)
      expect(errors[1]).toBe(f.s3.errors[0]?.error)
      expect(errors[1].stack).toBe(f.s3.errors[0]?.stack)
    }
    const after = await assertIndependent(f)
    expect(await f.h.read({ userId: 'owner',orderId: 'lookup',generationId: 'generation' }))
      .toEqual({ balance: 13,ledger: 13,grants: 13,order: 'pending',generation: 'queued' })
    expect(after.sessions.some(row => row.id === 'expired-session')).toBe(true)
    expect(after.orders.find(row => row.id === 'cancel')?.status).toBe('pending')
    expect(after.subscriptions.find(row => row.id === 'sub')?.grants_done).toBe(1)
    expect(f.s3.objects.has(backupKey)).toBe(!failBackup)
  } finally { await f.close() }
},60000)
