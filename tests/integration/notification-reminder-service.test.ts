import { runTakedownReminders as workersRunTakedownReminders, runNotificationCron as workersRunNotificationCron } from '../../src/server/platform/workers-notifications'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runTakedownReminders, runNotificationCron, type NotificationDependencies } from '../../src/server/notifications'
import { createD1NotificationQueryStore, createPostgresNotificationQueryStore } from '../../src/server/platform/database/notification-query-store'
import { createD1EmailOutboxStore, createPostgresEmailOutboxStore } from '../../src/server/platform/database/email-outbox-store'
import type { EmailConfig, Mailer } from '../../src/server/email'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const now = Date.parse('2026-10-27T12:00:00.000Z'), stamp = new Date(now).toISOString(), cutoff = new Date(now+12*3600_000).toISOString()
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })
/** 真实举报、发件箱和邮件状态；只控制外部Mailer及必要的候选读取交错。 */
async function setup(backend: BusinessBackend) {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now)
  const h = await createBusinessHarness(backend), markers = (n: number) => Array.from({ length: n }, (_, i) => h.d1 ? '?' : `$${i+1}`).join(',')
  const query = h.d1 ? createD1NotificationQueryStore(h.d1) : createPostgresNotificationQueryStore(h.pool!)
  const store = h.d1 ? createD1EmailOutboxStore(h.d1) : createPostgresEmailOutboxStore(h.pool!)
  const send = vi.fn(async (_message: Parameters<Mailer['send']>[0]) => ({ messageId: 'provider' }))
  const config: EmailConfig = { mailer: { send }, from: { email: 'from@example.com', name: 'Fixture' }, siteUrl: 'https://fixture.example', provider: 'resend' }
  let configured = true, original: unknown, remaining = 0, release: (() => void) | undefined, barrier: Promise<void> | undefined
  const capture = async <T>(work: () => Promise<T>) => { try { return await work() } catch (error) { original = error; throw error } }
  const deps: NotificationDependencies = { query: { ...query,
    dueReminders: async command => {
      const rows = await capture(() => query.dueReminders(command))
      if (remaining) { if (--remaining === 0) release!(); await barrier }
      return rows
    }, advanceReminder: command => capture(() => query.advanceReminder(command)),
  }, email: { store: { ...store, enqueue: command => capture(() => store.enqueue(command)), dueIds: at => capture(() => store.dueIds(at)) }, config: () => configured ? config : null },
    adminEmails: () => ['a@example.com', 'b@example.com'], chat: async () => {} }
  return { ...h, deps, send, config, original: () => original, configure: (value: boolean) => { configured = value },
    synchronize: () => { remaining = 2; barrier = new Promise<void>(resolve => { release = resolve }) },
    insert: (id: string, due: string, stage = 0, status = 'open') => h.database.execute(
      `INSERT INTO takedown_requests(id,reporter_name,reporter_email,content_ref,reason,due_at,reminder_stage,status,created_at) VALUES (${markers(8)},'2026-10-27T00:00:00.000Z')`,
      [id, 'Reporter', 'reporter@example.com', 'content', 'other', due, stage, status]),
    reports: () => h.database.query<Record<string, unknown>>('SELECT * FROM takedown_requests ORDER BY id'),
    mails: () => h.database.query<Record<string, unknown>>('SELECT * FROM email_outbox ORDER BY dedupe_key'),
    enqueue: (id: string, at = stamp) => store.enqueue({ configured: true, now: at, rows: [{ id, dedupeKey: id, template: 'generation_failed', toEmail: 'owner@example.com', userId: null, locale: 'en', params: '{"generationId":"job","credits":3}' }] }) }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}举报提醒与Cron原生服务`, () => {
  it('原12小时窗口含边界，停机过期直接stage2，已阶段1不重发；下一阶段使用独立稳定key', async () => {
    const h = await setup(backend)
    try {
      await h.insert('overdue', stamp); await h.insert('soon', cutoff)
      await h.insert('already', cutoff, 1); await h.insert('done', stamp, 2)
      await h.insert('future', new Date(Date.parse(cutoff)+1).toISOString()); await h.insert('closed', stamp, 0, 'rejected')
      expect(await runTakedownReminders(h.deps, { now })).toEqual({ reminded: 2 })
      const mails = await h.mails(); expect(mails).toHaveLength(4)
      expect(mails.map(row => row.dedupe_key)).toEqual(['admin_takedown:overdue:overdue:a@example.com', 'admin_takedown:overdue:overdue:b@example.com', 'admin_takedown:soon:due_soon:a@example.com', 'admin_takedown:soon:due_soon:b@example.com'])
      expect(mails.every(row => row.locale === 'zh' && row.status === 'sent')).toBe(true)
      expect(JSON.parse(String(mails[0].params))).toEqual({ reportId: 'overdue', stage: 'overdue', reason: 'other', generationId: null, dueAt: stamp })
      expect((await h.reports()).map(row => [row.id, row.reminder_stage])).toEqual([['already',1],['closed',0],['done',2],['future',0],['overdue',2],['soon',1]])
      expect(await runTakedownReminders(h.deps, { now })).toEqual({ reminded: 0 })
      expect(await runTakedownReminders(h.deps, { now: Date.parse(cutoff), takedownId: 'soon' })).toEqual({ reminded: 1 })
      expect(await h.mails()).toHaveLength(6); expect(h.send).toHaveBeenCalledTimes(6)
      expect(await runTakedownReminders(h.deps, { now, takedownId: "soon' OR 1=1 --" })).toEqual({ reminded: 0 })
    } finally { await h.close() }
  })
  it('候选51只处理50，排序留下最后一条且定点下一轮可处理', async () => {
    const h = await setup(backend)
    try {
      for (let i = 50; i >= 0; i--) await h.insert(`id${String(i).padStart(2,'0')}`, new Date(now+i*1000).toISOString())
      expect(await runTakedownReminders(h.deps, { now })).toEqual({ reminded: 50 })
      expect((await h.reports()).filter(row => row.reminder_stage === 0).map(row => row.id)).toEqual(['id50'])
      expect(await h.mails()).toHaveLength(100)
      expect(await runTakedownReminders(h.deps, { now, takedownId: 'id50' })).toEqual({ reminded: 1 })
      expect(await h.mails()).toHaveLength(102)
    } finally { await h.close() }
  })
  it('真实尾CHECK入箱false整批回滚不推进，仍继续下一举报', async () => {
    const h = await setup(backend), log = vi.spyOn(console,'error').mockImplementation(() => {})
    try {
      await h.insert('bad', new Date(now-1).toISOString()); await h.insert('good', stamp)
      if (h.d1) {
        await h.database.execute('CREATE TABLE reminder_mail_guard(ok INTEGER CONSTRAINT reminder_mail_check CHECK(ok=1))')
        await h.database.execute("CREATE TRIGGER reminder_mail_reject BEFORE INSERT ON email_outbox WHEN NEW.dedupe_key='admin_takedown:bad:overdue:b@example.com' BEGIN INSERT INTO reminder_mail_guard(ok) VALUES(0); END")
      } else await h.database.execute("ALTER TABLE email_outbox ADD CONSTRAINT reminder_mail_check CHECK(dedupe_key<>'admin_takedown:bad:overdue:b@example.com')")
      expect(await runTakedownReminders(h.deps, { now })).toEqual({ reminded: 1 })
      expect(h.original()).toBeInstanceOf(Error); expect(log).toHaveBeenCalledWith('email enqueue failed', ['admin_takedown:bad:overdue:a@example.com','admin_takedown:bad:overdue:b@example.com'], h.original())
      expect((await h.reports()).map(row => row.reminder_stage)).toEqual([0,2])
      expect((await h.mails()).map(row => row.dedupe_key)).toEqual(['admin_takedown:good:overdue:a@example.com','admin_takedown:good:overdue:b@example.com'])
      expect(h.send).toHaveBeenCalledTimes(2)
    } finally { await h.close() }
  })
  it('发送已提交但advance CHECK失败原抛，重跑去重入箱成功推进且不再次发送', async () => {
    const h = await setup(backend)
    try {
      await h.insert('target', stamp)
      if (h.d1) {
        await h.database.execute('CREATE TABLE reminder_stage_guard(ok INTEGER CONSTRAINT reminder_stage_check CHECK(ok=1))')
        await h.database.execute('CREATE TRIGGER reminder_stage_reject BEFORE UPDATE ON takedown_requests BEGIN INSERT INTO reminder_stage_guard(ok) VALUES(0); END')
      } else await h.database.execute('ALTER TABLE takedown_requests ADD CONSTRAINT reminder_stage_check CHECK(reminder_stage=0)')
      const error = await runTakedownReminders(h.deps, { now }).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error); expect(error).toBe(h.original()); expect((error as Error).stack).toBeTruthy()
      expect(await h.reports()).toMatchObject([{ reminder_stage: 0 }]); expect((await h.mails()).every(row => row.status === 'sent')).toBe(true)
      expect(h.send).toHaveBeenCalledTimes(2)
      await h.database.execute(h.d1 ? 'DROP TRIGGER reminder_stage_reject' : 'ALTER TABLE takedown_requests DROP CONSTRAINT reminder_stage_check')
      expect(await runTakedownReminders(h.deps, { now })).toEqual({ reminded: 1 })
      expect(await h.reports()).toMatchObject([{ reminder_stage: 2 }]); expect(await h.mails()).toHaveLength(2); expect(h.send).toHaveBeenCalledTimes(2)
    } finally { await h.close() }
  })
  it('两个实际旧候选交错保持原reminded候选计数，即使其中advance已被抢先完成', async () => {
    const h = await setup(backend)
    try {
      await h.insert('target', cutoff); h.synchronize()
      expect(await Promise.all([runTakedownReminders(h.deps, { now }),runTakedownReminders(h.deps, { now })])).toEqual([{ reminded: 1 },{ reminded: 1 }])
      expect(await h.reports()).toMatchObject([{ reminder_stage: 1 }]); expect(await h.mails()).toHaveLength(2); expect(h.send).toHaveBeenCalledTimes(2)
    } finally { await h.close() }
  })
  it('原未配置skipped仍为入箱成功而推进；无管理员也保持原空邮件成功政策', async () => {
    const h = await setup(backend)
    try {
      await h.insert('skipped', stamp); h.configure(false)
      expect(await runTakedownReminders(h.deps, { now })).toEqual({ reminded: 1 })
      expect((await h.mails()).map(row => [row.status,row.last_error])).toEqual([['skipped','email_not_configured'],['skipped','email_not_configured']])
      await h.insert('no-admin', stamp)
      expect(await runTakedownReminders({ ...h.deps, adminEmails: () => [] }, { now })).toEqual({ reminded: 1 })
      expect((await h.reports()).every(row => row.reminder_stage === 2)).toBe(true); expect(h.send).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
  it('提醒真实查询故障best effort原错日志，仍执行实际邮件补发与30天清理', async () => {
    const h = await setup(backend), log = vi.spyOn(console,'error').mockImplementation(() => {}), info = vi.spyOn(console,'log').mockImplementation(() => {})
    try {
      await h.enqueue('retry'); await h.enqueue('old', new Date(now-31*86400_000).toISOString())
      await h.database.execute("UPDATE email_outbox SET status='failed' WHERE id='old'")
      await h.database.execute('ALTER TABLE takedown_requests RENAME TO unavailable_takedowns')
      await expect(runNotificationCron(h.deps)).resolves.toBeUndefined()
      expect(h.original()).toBeInstanceOf(Error); expect(log).toHaveBeenCalledWith('notify takedown reminders failed',h.original())
      expect(await h.mails()).toMatchObject([{ id: 'retry',status: 'sent',attempts: 1,delivery_claim: null }])
      expect(await h.mails()).toHaveLength(1); expect(h.send).toHaveBeenCalledTimes(1); expect(info).toHaveBeenCalledWith('email retry',{ retried: 1 })
    } finally { await h.close() }
  })
  it('邮件维护未知真实DB故障原抛，不被举报best effort吞成正常Cron完成', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE email_outbox RENAME TO unavailable_outbox')
      const error = await runNotificationCron(h.deps).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error); expect(error).toBe(h.original()); expect((error as Error).stack).toBeTruthy()
      expect(h.send).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
})
it('默认Workers提醒与Cron真实装配兼容，无原生依赖回退环境', async () => {
  const h = await setup('d1')
  try {
    await h.insert('target', stamp)
    const env = { DB: h.d1, SITE_URL: h.config.siteUrl, EMAIL_FROM: h.config.from.email, EMAIL: h.config.mailer, ADMIN_EMAILS: 'admin@example.com' } as Env
    expect(await workersRunTakedownReminders(env,{ now })).toEqual({ reminded: 1 })
    await h.enqueue('retry'); await workersRunNotificationCron(env)
    expect(await h.reports()).toMatchObject([{ reminder_stage: 2 }]); expect((await h.mails()).every(row => row.status === 'sent')).toBe(true)
    expect(h.send).toHaveBeenCalledTimes(2)
  } finally { await h.close() }
})
