import { gunzipSync } from 'node:zlib'
import { afterEach,expect,it,vi } from 'vitest'
import { clock,setupDevMaintenance } from './postgres-dev-maintenance-fixture'
import { createRestoreHarness } from './postgres-restore-harness'

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })
const paths: [string,unknown][] = [['/subscription-grants',{ days: 0 }],['/sweep',{ days: 0 }],['/expire-credits',{ days: 2 }],
  ['/emails?ref=generation',undefined],['/takedown-reminders',{ takedownId: 'report',hours: 0 }],
  ['/dead-letter',{ generationId: 'generation' }],['/mock-finish',{ generationId: 'other-generation',polls: 5 }],
  ['/reconcile-sweep',{ minutes: 0 }],['/health-check',{}],['/backup',{}]]
it('完整十动作同router无Env：逐Request可信远端全部404/19表零写；本机实际补月/到期/退款/出片/对账/告警/备份',async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(clock)
  const f = await setupDevMaintenance()
  try {
    const before = await f.snapshot(), requests = f.s3.requests.length
    expect(Object.keys(before)).toHaveLength(19)
    for (const [path,body] of paths) {
      const denied = await f.request(path,body,'owner','203.0.113.9')
      expect(denied.status).toBe(404); expect(await denied.json()).toEqual({ error: 'not_found' })
    }
    expect(await f.snapshot()).toEqual(before); expect(f.s3.requests).toHaveLength(requests)
    async function json<T = unknown>(path: string,body?: unknown,user = 'owner') {
      const response = await f.request(path,body,user)
      expect(response.status).toBe(200)
      return response.json() as Promise<T>
    }
    expect(await json('/subscription-grants',{ days: 0 })).toEqual({ checked: 1,granted: 1,credits: 23 })
    expect(await json('/sweep',{ days: 0 })).toEqual({ uploads: 1,outputs: 0 })
    expect(f.s3.objects.has('uploads/owner/expired')).toBe(false)
    expect(await json('/expire-credits',{ days: 2 })).toEqual({ credits: 20 })
    expect(await json('/takedown-reminders',{ takedownId: 'report',hours: 0 })).toEqual({ reminded: 1 })
    expect(await json('/dead-letter',{ generationId: 'generation' })).toEqual({ failed: true })
    expect(await json('/dead-letter',{ generationId: 'generation' })).toEqual({ failed: false })
    expect(await f.h.database.first("SELECT status,refunded,error_code,error_message FROM generations WHERE id='generation'"))
      .toEqual({ status: 'failed',refunded: 1,error_code: 'dead_letter',error_message: 'Queue message (poll) exhausted its retries' })
    expect(await json('/mock-finish',{ generationId: 'other-generation',polls: 5 },'other')).toEqual({ ok: true })
    expect(f.s3.objects.get('outputs/other/other-generation.mp4')).toEqual(f.bytes)
    expect(f.s3.requests.filter(row => row.method === 'GET' && row.key === 'templates/source.mp4')).not.toHaveLength(0)
    expect(await json('/reconcile-sweep',{ minutes: 0 })).toEqual({ checked: 1,processed: 1 })
    expect(await f.h.read({ userId: 'owner',orderId: 'lookup',generationId: 'generation' }))
      .toEqual({ balance: 40,ledger: 40,grants: 40,order: 'paid',generation: 'failed' })
    const health = await json<{ alerts: { kind: string }[] }>('/health-check',{})
    expect(health.alerts.map((row: { kind: string }) => row.kind)).toEqual(['dead_letter'])
    const emails = await json<{ emails: { template: string; params: unknown }[] }>('/emails?ref=generation')
    expect(emails.emails.map((row: { template: string }) => row.template).sort()).toEqual(['generation_failed','generation_succeeded'])
    expect(emails.emails.every((row: { params: unknown }) => typeof row.params === 'object')).toBe(true)
    const summary = await json<{ key: string; bytes: number }>('/backup',{})
    expect(summary.key).toBe('backups/postgres/2035-06-02.sql.gz')
    const gzip = f.s3.objects.get(summary.key)!
    expect(summary.bytes).toBe(gzip.length); expect(gunzipSync(gzip).length).toBeGreaterThan(gzip.length)
    const restore = await createRestoreHarness()
    try {
      const db = await restore.restore(gzip)
      expect((await db.query(`SELECT credits FROM "${f.h.schema!}".users WHERE id='owner'`)).rows).toEqual([{ credits: 40 }])
      expect((await db.query(`SELECT COUNT(*)::int AS n FROM "${f.h.schema!}".sessions`)).rows).toEqual([{ n: 0 }])
    } finally { await restore.close() }
  } finally { await f.close() }
},60000)
it('错误owner不退款/不arm；真实退款尾CHECK触HTTP500并保19表，修约束后唯一退款不改别人的任务',async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(clock)
  const f = await setupDevMaintenance(); vi.spyOn(console,'error').mockImplementation(() => {})
  try {
    const before = await f.snapshot()
    for (const path of ['/dead-letter','/mock-finish']) {
      const response = await f.request(path,{ generationId: 'other-generation',polls: 1 })
      expect(response.status).toBe(404); expect(await response.json()).toEqual({ error: 'not_found' })
    }
    expect(await f.snapshot()).toEqual(before)
    await f.h.database.execute("ALTER TABLE generations ADD CONSTRAINT dev_failure_tail CHECK(status<>'failed')")
    const response = await f.request('/dead-letter',{ generationId: 'generation' })
    const original = f.caught()
    expect(response.status).toBe(500); expect(original).toMatchObject({ code: '23514',constraint: 'dev_failure_tail' })
    expect(original).toBeInstanceOf(Error)
    expect(original instanceof Error ? original.stack : undefined).toBeTruthy()
    expect(await f.snapshot()).toEqual(before)
    await f.h.database.execute('ALTER TABLE generations DROP CONSTRAINT dev_failure_tail')
    expect((await f.request('/dead-letter',{ generationId: 'generation' })).status).toBe(200)
    expect((await f.request('/dead-letter',{ generationId: 'generation' })).status).toBe(200)
    expect(await f.h.database.query("SELECT idempotency_key,delta FROM credit_ledger WHERE idempotency_key='generation_refund:generation'"))
      .toEqual([{ idempotency_key: 'generation_refund:generation',delta: 10 }])
    expect((await f.snapshot()).generations.find(row => row.id === 'other-generation')).toEqual(before.generations.find(row => row.id === 'other-generation'))
  } finally { await f.close() }
},30000)
