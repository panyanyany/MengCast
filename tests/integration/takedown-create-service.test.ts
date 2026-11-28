import { createTakedown as workersCreateTakedown } from '../../src/server/platform/workers-takedown-create'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { site } from '../../src/config/site'
import { createTakedown, parseTakedown, type TakedownCreateDependencies } from '../../src/server/takedown'
import { notifyTakedownCreated, type NotificationDependencies } from '../../src/server/notifications'
import { createD1TakedownCreateStore, createPostgresTakedownCreateStore } from '../../src/server/platform/database/takedown-create-store'
import { createD1NotificationQueryStore, createPostgresNotificationQueryStore } from '../../src/server/platform/database/notification-query-store'
import { createD1EmailOutboxStore, createPostgresEmailOutboxStore } from '../../src/server/platform/database/email-outbox-store'
import type { Mailer } from '../../src/server/email'
import type { UserRow } from '../../src/server/types'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const now = '2026-10-27T00:00:00.000Z', shareA = 'abcdefghijklmnop', shareB = 'qrstuvwxyzABCDEF'
const genA = 'gen_abcdefghijklmnop', genB = 'gen_qrstuvwxyzABCDEF'
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })
const input = (contentRef = 'unresolved content', details = '', email = 'guest@example.com') => parseTakedown({ name: ' Reporter ', email, contentRef, reason: 'copyright', details, isDepicted: true, attest: true })
/** 原生存储+真实通知/发件箱；仅Mailer受控，不冒称真实外部发信联调。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  await h.seed({ userId: 'reporter',orderId: 'order',generationId: genA })
  await h.database.execute(`UPDATE generations SET share_id='${shareA}' WHERE id='${genA}'`)
  await h.database.execute(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,provider,created_at,updated_at,share_id) VALUES ('${genB}','reporter','default','short',5,10,'upload','mock','2026','2026','${shareB}')`)
  const reporter = (await h.database.first<UserRow>("SELECT * FROM users WHERE id='reporter'"))!
  const realStore = h.d1 ? createD1TakedownCreateStore(h.d1) : createPostgresTakedownCreateStore(h.pool!)
  let original: unknown, stack: string | undefined
  const observe = <T extends object>(target: T): T => new Proxy(target,{ get(object,key) {
    const value = Reflect.get(object,key)
    return typeof value === 'function' ? async (...args: unknown[]) => { try { return await value.apply(object,args) } catch (error) { original = error; stack = error instanceof Error ? error.stack : undefined; throw error } } : value
  } })
  const store = observe(realStore), shareLookup = vi.spyOn(store,'generationIdByShareId')
  const send = vi.fn(async (_message: Parameters<Mailer['send']>[0]) => ({ messageId: 'fixture-message' }))
  const notification: NotificationDependencies = { query: h.d1 ? createD1NotificationQueryStore(h.d1) : createPostgresNotificationQueryStore(h.pool!),
    email: { store: h.d1 ? createD1EmailOutboxStore(h.d1) : createPostgresEmailOutboxStore(h.pool!), config: () => ({ mailer: { send }, from: { email: 'from@example.com', name: 'Fixture' }, siteUrl: 'https://fixture.example', provider: 'resend' }) },
    adminEmails: () => ['admin@example.com'], chat: async () => {} }
  const notify = vi.fn(async (row: Parameters<TakedownCreateDependencies['notify']>[0]) => {
    expect(await h.database.first('SELECT id FROM takedown_requests WHERE id='+ (h.d1 ? '?' : '$1'),[row.id])).toEqual({ id: row.id })
    await notifyTakedownCreated(notification,row)
  })
  const deps: TakedownCreateDependencies = { store,notify }
  return { ...h, deps, reporter, send, notify, shareLookup, error: () => ({ original,stack }), rows: () => h.database.query<Record<string,unknown>>('SELECT * FROM takedown_requests ORDER BY id'), mails: () => h.database.query<Record<string,unknown>>('SELECT * FROM email_outbox ORDER BY dedupe_key') }
}
for (const backend of ['d1','postgres'] as const) describe(`${backend}举报创建服务`, () => {
  it('服务生成随机ID/站点SLA时间，完整原行先提交，匿名无回执且管理员真实入箱发送', async () => {
    const h = await setup(backend)
    try {
      vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now)
      const result = await createTakedown(h.deps,input(),null,null)
      const dueAt = new Date(Date.parse(now)+site.takedownSlaHours*3600_000).toISOString()
      expect(result).toEqual({ id: expect.stringMatching(/^tdr_/),dueAt })
      expect(await h.rows()).toEqual([{ id: result.id,reporter_name: 'Reporter',reporter_email: 'guest@example.com',reporter_user_id: null,content_ref: 'unresolved content',generation_id: null,reason: 'copyright',details: null,is_depicted: 1,status: 'open',due_at: dueAt,locale: null,created_at: now,resolved_at: null,resolved_by: null,resolution_note: null,reminder_stage: 0 }])
      expect(h.notify).toHaveBeenCalledWith(expect.objectContaining({ id: result.id,receipt: false,locale: null }))
      expect(await h.mails()).toEqual([expect.objectContaining({ dedupe_key: `admin_takedown:${result.id}:new:admin@example.com`,status: 'sent',locale: 'zh' })]); expect(h.send).toHaveBeenCalledOnce()
      const next = await createTakedown(h.deps,input(),null,'en'); expect(next.id).not.toBe(result.id)
    } finally { await h.close() }
  })
  it('原generation定位优先级：contentRef先于details，任一显式ID均先于分享链接', async () => {
    const h = await setup(backend)
    try {
      const cases = [input(genA,genB),input(`/v/${shareA}`,genB),input(`/v/${shareB} ${genA}`,genB),input(`${genA}EXTRA`,genB)]
      for (const [index,report] of cases.entries()) {
        const result = await createTakedown(h.deps,report,null,'zh')
        expect((await h.rows()).find(row => row.id === result.id)?.generation_id).toBe(index === 1 ? genB : genA)
      }
      expect(h.shareLookup).not.toHaveBeenCalled()
      const missing = 'gen_1234567890ABCDEF'; const result = await createTakedown(h.deps,input(missing),null,'en')
      expect((await h.rows()).find(row => row.id === result.id)?.generation_id).toBe(missing)
    } finally { await h.close() }
  })
  it('分享定位contentRef优先/details后备，语言前缀及16位边界/缺失保持原规则', async () => {
    const h = await setup(backend)
    try {
      const cases: Array<[string,string,string|null]> = [[`https://site.example/zh/v/${shareA}`,`/v/${shareB}`,genA],['description',`https://site.example/en/v/${shareB}`,genB],[`/v/${shareA}X`,'',null],['/v/1111111111111111','',null],['description','',null]]
      for (const [ref,details,expected] of cases) { const result = await createTakedown(h.deps,input(ref,details),null,null); expect((await h.rows()).find(row => row.id === result.id)?.generation_id).toBe(expected) }
      expect(h.shareLookup.mock.calls.map(args => args[0])).toEqual([shareA,shareB,'1111111111111111'])
    } finally { await h.close() }
  })
  it('复用parse原截断/trim规则后定位，截断之外ID不会被搜索', async () => {
    const h = await setup(backend)
    try {
      const report = parseTakedown({ name: ' '+ 'n'.repeat(210),email: ' guest@example.com ',contentRef: 'x'.repeat(2000)+genA,details: 'd'.repeat(5000)+genB,reason: 'other',attest: true })
      const result = await createTakedown(h.deps,report,null,'en'), row = (await h.rows()).find(row => row.id === result.id)!
      expect(row).toMatchObject({ reporter_name: 'n'.repeat(200),content_ref: 'x'.repeat(2000),details: 'd'.repeat(5000),generation_id: null,is_depicted: 0 }); expect(h.shareLookup).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
  it('仅登录本人邮箱忽略大小写获回执，其他邮箱不回执；真实locale/稳定key入箱', async () => {
    const h = await setup(backend)
    try {
      const own = await createTakedown(h.deps,input('own content','','REPORTER@example.com'),h.reporter,'en')
      const other = await createTakedown(h.deps,input('other content','','other@example.com'),h.reporter,'zh')
      expect(h.notify.mock.calls.map(([row]) => row.receipt)).toEqual([true,false])
      const receipts = (await h.mails()).filter(row => row.template === 'takedown_received')
      expect(receipts).toEqual([expect.objectContaining({ dedupe_key: `takedown_received:${own.id}`,to_email: 'REPORTER@example.com',user_id: 'reporter',locale: 'en',status: 'sent' })])
      expect((await h.rows()).find(row => row.id === other.id)).toMatchObject({ reporter_user_id: 'reporter',locale: 'zh' })
    } finally { await h.close() }
  })
  for (const kind of ['lookup','insert'] as const) it(`真实${kind}数据库错误原对象抛出，零举报零通知`, async () => {
    const h = await setup(backend)
    try {
      if (kind === 'lookup') await h.database.execute('ALTER TABLE generations RENAME TO unavailable_generations')
      else if (h.d1) { await h.database.execute('CREATE TABLE create_guard(ok INTEGER CONSTRAINT create_check CHECK(ok=1))'); await h.database.execute('CREATE TRIGGER create_reject AFTER INSERT ON takedown_requests BEGIN INSERT INTO create_guard(ok) VALUES(0); END') }
      else await h.database.execute("ALTER TABLE takedown_requests ADD CONSTRAINT create_check CHECK(reporter_name<>'Reporter')")
      const error: unknown = await createTakedown(h.deps,input(kind === 'lookup' ? `/v/${shareA}` : 'description'),null,null).catch(error => error)
      expect(error).toBeInstanceOf(Error); expect(error).toBe(h.error().original); expect((error as Error).stack).toBe(h.error().stack)
      expect(await h.rows()).toEqual([]); expect(h.notify).not.toHaveBeenCalled(); expect(await h.mails()).toEqual([])
    } finally { await h.close() }
  })
  it('注入通知异常原对象抛出但举报已提交，不声称回滚或自动重试', async () => {
    const h = await setup(backend)
    try {
      const error = new Error('notification dependency failed'); h.notify.mockRejectedValueOnce(error)
      await expect(createTakedown(h.deps,input(),null,null)).rejects.toBe(error)
      expect(await h.rows()).toHaveLength(1); expect(await h.mails()).toEqual([]); expect(h.notify).toHaveBeenCalledOnce()
    } finally { await h.close() }
  })
})
it('默认Workers真实D1存储和通知best effort：原发信故障日志不撤销举报', async () => {
  const h = await setup('d1'), log = vi.spyOn(console,'error').mockImplementation(() => {})
  try {
    const result = await workersCreateTakedown({ DB: h.d1, KV: h.kv, ADMIN_EMAILS: 'admin@example.com', SITE_URL: 'https://fixture.example', EMAIL_FROM: 'from@example.com', EMAIL: { send: async () => { throw Object.assign(new Error('mailer down'), { code: 'E_SUPPRESSED' }) } } } as unknown as Env,input(),null,'zh')
    expect((await h.rows()).find(row => row.id === result.id)).toMatchObject({ generation_id: null,status: 'open' }); expect(await h.mails()).toHaveLength(1)
    expect(await h.mails()).toEqual([expect.objectContaining({ status: 'failed',attempts: 1 })]); expect(log).toHaveBeenCalled()
  } finally { await h.close() }
})
