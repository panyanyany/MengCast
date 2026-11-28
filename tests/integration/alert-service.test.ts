import { runHealthCheck as workersRunHealthCheck } from '../../src/server/platform/workers-alerts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { collectHealthStats, runHealthCheck, notifyAlertChat, ALERT_RULES, type HealthDependencies, type Alert } from '../../src/server/alerts'
import { createD1HealthQueryStore, createPostgresHealthQueryStore } from '../../src/server/platform/database/health-query-store'
import { createD1EmailOutboxStore, createPostgresEmailOutboxStore } from '../../src/server/platform/database/email-outbox-store'
import type { HealthQueryWindows } from '../../src/server/health-query-store'
import type { EmailConfig, Mailer } from '../../src/server/email'
import type { VideoBalance } from '../../src/server/video-balance'
import { createBestEffortKvAlertDedupe } from '../../src/server/platform/cloudflare-cache'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const now = Date.parse('2026-10-27T12:10:00.000Z'), bucket = '2026-10-27T12'
const alert: Alert = { kind: 'job_backlog', count: 1, total: null, windowMinutes: 30, detail: null }
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })
/** 排队任务不触碰积分；指标、出箱和发送写回均走真实原生实现。缓存仅为受控能力夹具。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  await h.seed({ userId: 'owner', orderId: 'order', generationId: 'job' })
  const health = h.d1 ? createD1HealthQueryStore(h.d1) : createPostgresHealthQueryStore(h.pool!)
  const store = h.d1 ? createD1EmailOutboxStore(h.d1) : createPostgresEmailOutboxStore(h.pool!)
  const send = vi.fn(async (_message: Parameters<Mailer['send']>[0]) => ({ messageId: 'provider' }))
  const config: EmailConfig = { mailer: { send }, from: { email: 'from@example.com', name: 'Fixture' }, siteUrl: 'https://fixture.example', provider: 'resend' }
  const values = new Map<string,string>(), seen: HealthQueryWindows[] = []
  const get = vi.fn(async (key: string) => values.get(key) ?? null)
  const put = vi.fn(async (key: string,value: string,_ttl?: number) => { values.set(key,value) })
  const post = vi.fn(async (_text: string) => {}), balance = vi.fn(async (): Promise<VideoBalance | null> => null)
  let configured = true, original: unknown
  const capture = async <T>(work: () => Promise<T>) => { try { return await work() } catch (error) { original = error; throw error } }
  const deps: HealthDependencies = { healthStore: { readHealthStats: w => { seen.push(w); return capture(() => health.readHealthStats(w)) } },
    email: { store: { ...store, enqueue: command => capture(() => store.enqueue(command)) }, config: () => configured ? config : null },
    adminEmails: () => ['a@example.com','b@example.com'],
    dedupe: createBestEffortKvAlertDedupe({ get, put: async (key,value,options) => put(key,value,options?.expirationTtl), delete: async () => {} }), chat: { enabled: true,post }, balance }
  return { ...h, deps,send,config,values,seen,get,put,post,balance, original: () => original, configure: (value: boolean) => { configured = value },
    mails: () => h.database.query<Record<string,unknown>>('SELECT * FROM email_outbox ORDER BY dedupe_key') }
}
for (const backend of ['d1','postgres'] as const) describe(`${backend}原生告警服务`, () => {
  it('复用evaluate/bucket、同桶重复仅持久两条中文邮件，换桶新提醒；聊天TTL7小时', async () => {
    const h = await setup(backend), log = vi.spyOn(console,'error').mockImplementation(() => {})
    try {
      const first = await runHealthCheck(h.deps,{ now })
      expect(first.bucket).toBe(bucket); expect(first.alerts).toEqual([alert]); expect(first.stats.backlog).toBe(1)
      await runHealthCheck(h.deps,{ now: now+1000 })
      const mails = await h.mails(); expect(mails).toHaveLength(2)
      expect(mails.map(row => [row.dedupe_key,row.locale,row.status])).toEqual([
        [`admin_alert:job_backlog:${bucket}:a@example.com`,'zh','sent'],[`admin_alert:job_backlog:${bucket}:b@example.com`,'zh','sent']])
      expect(JSON.parse(String(mails[0].params))).toEqual(alert); expect(h.send).toHaveBeenCalledTimes(2)
      expect(h.send.mock.calls[0][0].text).toContain('https://fixture.example/admin')
      expect(h.put).toHaveBeenCalledWith(`alert_chat:job_backlog:${bucket}`,'1',25200)
      expect(h.values.get(`alert_chat:job_backlog:${bucket}`)).toBe('1'); expect(h.post).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledWith('[alert]',JSON.stringify(alert))
      await runHealthCheck(h.deps,{ now: Date.parse('2026-10-27T18:10:00.000Z') })
      expect(await h.mails()).toHaveLength(4); expect(h.send).toHaveBeenCalledTimes(4); expect(h.post).toHaveBeenCalledTimes(2)
    } finally { await h.close() }
  })
  it('业务计算全部窗口与重试阈值，since只覆盖统计起点不改变backlog', async () => {
    const h = await setup(backend)
    try {
      expect((await collectHealthStats(h.deps,now)).backlog).toBe(1)
      const start = (kind: keyof typeof ALERT_RULES) => new Date(now-ALERT_RULES[kind].windowMinutes*60000).toISOString()
      expect(h.seen[0]).toEqual({ generationSince:start('generation_failures'),deadLetterSince:start('dead_letter'),providerAccountSince:start('provider_account'),
        backlogBefore:start('job_backlog'),webhookSince:start('payment_webhook'),reviewSince:start('payment_review'),emailSince:start('email_failures'),emailStuckAttempts:3 })
      expect((await collectHealthStats(h.deps,now,'2099')).backlog).toBe(1)
      expect(h.seen[1]).toEqual({ generationSince:'2099',deadLetterSince:'2099',providerAccountSince:'2099',backlogBefore:start('job_backlog'),webhookSince:'2099',reviewSince:'2099',emailSince:'2099',emailStuckAttempts:3 })
    } finally { await h.close() }
  })
  it('UTC分钟<5才查余额，低余额沿原规则告警；余额失败记录原message而统计继续', async () => {
    const h = await setup(backend), log = vi.spyOn(console,'error').mockImplementation(() => {})
    try {
      h.balance.mockResolvedValue({ provider:'fixture',amount:9,currency:'USD' })
      const early = Date.parse('2026-10-27T12:04:59.999Z')
      expect((await collectHealthStats(h.deps,early)).providerBalance).toEqual({ provider:'fixture',amount:9,currency:'USD' })
      expect((await collectHealthStats(h.deps,early+1)).providerBalance).toBeNull(); expect(h.balance).toHaveBeenCalledTimes(1)
      const result = await runHealthCheck(h.deps,{ now:early })
      expect(result.alerts.map(a => a.kind)).toEqual(['provider_balance','job_backlog'])
      h.balance.mockRejectedValueOnce(new Error('fixture balance network'))
      const stats = await collectHealthStats(h.deps,Date.parse('2026-10-27T13:00:00.000Z'))
      expect(stats.providerBalance).toBeNull(); expect(stats.backlog).toBe(1)
      expect(log).toHaveBeenCalledWith('[alert] provider balance check failed','fixture balance network')
    } finally { await h.close() }
  })
  for (const fault of ['get','put','post'] as const) it(`聊天${fault}故障best effort，保原先写缓存再发送政策`, async () => {
    const h = await setup(backend), log = vi.spyOn(console,'error').mockImplementation(() => {})
    try {
      const error = new Error(`fixture ${fault}`)
      h[fault].mockRejectedValueOnce(error)
      await expect(runHealthCheck(h.deps,{ now })).resolves.toMatchObject({ alerts:[alert] })
      expect((await h.mails()).every(row => row.status==='sent')).toBe(true); expect(h.send).toHaveBeenCalledTimes(2)
      expect(log).toHaveBeenCalledWith('[alert] chat notify failed','job_backlog',error.message)
      if (fault==='post') {
        expect(h.values.get(`alert_chat:job_backlog:${bucket}`)).toBe('1')
        await notifyAlertChat(h.deps,alert,bucket); expect(h.post).toHaveBeenCalledTimes(1)
      } else expect(h.post).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
  it('未启用聊天不读写缓存，邮件未配置仍skipped而不是伪sent', async () => {
    const h = await setup(backend); vi.spyOn(console,'error').mockImplementation(() => {})
    try {
      h.configure(false)
      expect((await runHealthCheck({ ...h.deps,chat:{ ...h.deps.chat,enabled:false } },{ now })).alerts).toEqual([alert])
      expect(await h.mails()).toHaveLength(2); expect((await h.mails()).every(row => row.status==='skipped')).toBe(true)
      expect(h.get).not.toHaveBeenCalled(); expect(h.put).not.toHaveBeenCalled(); expect(h.post).not.toHaveBeenCalled(); expect(h.send).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
  it('真实指标DB异常保原对象和stack原抛，无健康结果或告警发送', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE generations RENAME TO unavailable_generations')
      const error = await runHealthCheck(h.deps,{ now }).catch((error:unknown)=>error)
      expect(error).toBeInstanceOf(Error); expect(error).toBe(h.original()); expect((error as Error).stack).toBeTruthy()
      expect(await h.mails()).toEqual([]); expect(h.send).not.toHaveBeenCalled(); expect(h.post).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
  it('真实入箱尾CHECK全批回滚并记原错，原best effort邮件失败不阻断聊天', async () => {
    const h = await setup(backend), log = vi.spyOn(console,'error').mockImplementation(() => {})
    try {
      if (h.d1) {
        await h.database.execute('CREATE TABLE alert_mail_guard(ok INTEGER CONSTRAINT alert_mail_check CHECK(ok=1))')
        await h.database.execute("CREATE TRIGGER alert_mail_reject BEFORE INSERT ON email_outbox WHEN NEW.to_email='b@example.com' BEGIN INSERT INTO alert_mail_guard(ok) VALUES(0); END")
      } else await h.database.execute("ALTER TABLE email_outbox ADD CONSTRAINT alert_mail_check CHECK(to_email<>'b@example.com')")
      expect((await runHealthCheck(h.deps,{ now })).alerts).toEqual([alert])
      expect(h.original()).toBeInstanceOf(Error); expect(log).toHaveBeenCalledWith('email enqueue failed',[`admin_alert:job_backlog:${bucket}:a@example.com`,`admin_alert:job_backlog:${bucket}:b@example.com`],h.original())
      expect(await h.mails()).toEqual([]); expect(h.send).not.toHaveBeenCalled(); expect(h.post).toHaveBeenCalledTimes(1)
    } finally { await h.close() }
  })
})
it('默认Workers真实指标/D1邮件/KV/聊天协议装配保持兼容', async () => {
  const h = await setup('d1'); vi.spyOn(console,'error').mockImplementation(() => {})
  const fetcher = vi.fn(async () => new Response('{}',{ status:200 })); vi.stubGlobal('fetch',fetcher)
  try {
    const env = { DB:h.d1,SITE_URL:h.config.siteUrl,EMAIL_FROM:h.config.from.email,EMAIL:h.config.mailer,ADMIN_EMAILS:'Admin@Example.com',PAYMENT_NOTIFY_WEBHOOK_URL:'https://chat.example/hook',
      KV:{ get:h.get,put:async (key:string,value:string,options:{ expirationTtl?:number }) => h.put(key,value,options.expirationTtl) } } as unknown as Env
    expect((await workersRunHealthCheck(env,{ now })).alerts).toEqual([alert]); await workersRunHealthCheck(env,{ now })
    expect(await h.mails()).toMatchObject([{ to_email:'admin@example.com',locale:'zh',status:'sent' }]); expect(await h.mails()).toHaveLength(1)
    expect(h.send).toHaveBeenCalledTimes(1); expect(fetcher).toHaveBeenCalledTimes(1); expect(h.put).toHaveBeenCalledWith(`alert_chat:job_backlog:${bucket}`,'1',25200)
  } finally { await h.close() }
})
