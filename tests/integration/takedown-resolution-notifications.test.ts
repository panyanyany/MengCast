import { afterEach, describe, expect, it, vi } from 'vitest'
import { notifyTakedownResolution, notifyTakedownResolved, type NotificationDependencies, type TakedownResolutionNotification } from '../../src/server/notifications'
import type { EmailConfig, Mailer } from '../../src/server/email'
import type { TakedownRow } from '../../src/server/types'
import { createD1NotificationQueryStore, createPostgresNotificationQueryStore } from '../../src/server/platform/database/notification-query-store'
import { createD1EmailOutboxStore, createPostgresEmailOutboxStore } from '../../src/server/platform/database/email-outbox-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { missingRefundSnapshot } from './missing-generation-refund-contract'

afterEach(() => vi.restoreAllMocks())
const owners = [{ userId: 'owner', videos: 2 }, { userId: 'other', videos: 3 }]

/** 只建立真实收件人和举报；无需复制支付账务夹具，所有余额初始为零。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  try {
    await h.database.execute(`INSERT INTO users(id,email,locale,status,created_at) VALUES
      ('owner','owner@example.com','zh','active','2035'),('other','other@example.com','en','active','2035'),
      ('banned','banned@example.com','zh','banned','2035'),('deleted','deleted@example.com','en','deleted','2035')`)
    await h.database.execute(`INSERT INTO takedown_requests
      (id,reporter_name,reporter_email,reporter_user_id,locale,content_ref,reason,due_at,created_at)
      VALUES ('report','举报人','owner@example.com','owner','zh','ref','copyright','2036','2035')`)
    const query = h.d1 ? createD1NotificationQueryStore(h.d1) : createPostgresNotificationQueryStore(h.pool!)
    const store = h.d1 ? createD1EmailOutboxStore(h.d1) : createPostgresEmailOutboxStore(h.pool!)
    let configured = true, sendError: Error | null = null, original: unknown, stack: string | undefined
    const calls = { query: 0, enqueue: 0 }
    /** 记录实际驱动错误身份，不伪造查询或入箱结果。 */
    async function actual<T>(work: () => Promise<T>): Promise<T> {
      try { return await work() } catch (error) {
        original = error; stack = error instanceof Error ? error.stack : undefined
        throw error
      }
    }
    const send = vi.fn(async (_message: Parameters<Mailer['send']>[0]) => {
      if (sendError) throw sendError
      return { messageId: 'provider' }
    })
    const config: EmailConfig = { mailer: { send }, from: { email: 'from@example.com', name: 'Fixture' },
      siteUrl: 'https://fixture.example', provider: 'resend' }
    const deps: NotificationDependencies = { query: { ...query, activeRecipient(id) {
      calls.query++; return actual(() => query.activeRecipient(id))
    } }, email: { store: { ...store, enqueue(command) {
      calls.enqueue++; return actual(() => store.enqueue(command))
    } }, config: () => configured ? config : null }, adminEmails: () => [], chat: async () => {} }
    const report = await h.database.first<TakedownRow>("SELECT * FROM takedown_requests WHERE id='report'")
    if (!report) throw new Error('Missing actual notification report')
    return { ...h, deps, report, calls, send, original: () => original, stack: () => stack,
      before: await missingRefundSnapshot(h), configured: (value: boolean) => { configured = value },
      failSend: (error: Error) => { sendError = error },
      rows: () => h.database.query<Record<string, unknown>>('SELECT * FROM email_outbox ORDER BY dedupe_key') }
  } catch (error) { await h.close(); throw error }
}
type Fixture = Awaited<ReturnType<typeof setup>>

/** 新入口只允许发件箱变化；其余完整十六表中的业务、隔离用户与三账不变。 */
async function isolated(f: Fixture, before = f.before) {
  const after = await missingRefundSnapshot(f)
  for (const table of Object.keys(before).filter(t => t !== 'email_outbox')) expect(after[table]).toEqual(before[table])
}

/** 精确核对稳定身份、收件人、语言、参数及持久状态，不以send调用替代入箱证据。 */
async function emails(f: Fixture, expected: Array<{ key: string; user: string | null; to: string; locale: string; videos?: number }>,
  status = 'sent', attempts = 1) {
  const rows = await f.rows()
  expect(rows).toHaveLength(expected.length)
  expect(rows.map(row => ({ key: row.dedupe_key, user: row.user_id, to: row.to_email, locale: row.locale,
    params: JSON.parse(String(row.params)), template: row.template, status: row.status, attempts: row.attempts }))).toEqual(expected.map(e => ({
    key: e.key, user: e.user, to: e.to, locale: e.locale,
    params: e.videos === undefined ? { reportId: 'report', outcome: 'removed' } : { reportId: 'report', videos: e.videos },
    template: e.videos === undefined ? 'takedown_resolved' : 'content_removed', status, attempts,
  })))
  return rows
}
const ownerEmail = { key: 'content_removed:report:owner', user: 'owner', to: 'owner@example.com', locale: 'zh', videos: 2 }
const otherEmail = { key: 'content_removed:report:other', user: 'other', to: 'other@example.com', locale: 'en', videos: 3 }
const reporterEmail = { key: 'takedown_resolved:report', user: 'owner', to: 'owner@example.com', locale: 'zh' }

for (const backend of ['d1', 'postgres'] as const) describe(`${backend}可空举报通知与稳定事件身份`, () => {
  it('report:null保留作者，重复owner及并发重放只入箱发送一次，后来report不改已存行', async () => {
    const f = await setup(backend)
    try {
      const input: TakedownResolutionNotification = { reportId: 'report', report: null, outcome: 'removed',
        owners: [...owners, owners[0], { userId: 'banned', videos: 4 }, { userId: 'deleted', videos: 5 }, { userId: 'missing', videos: 6 }] }
      await Promise.all(Array.from({ length: 4 }, () => notifyTakedownResolution(f.deps, input)))
      const before = await emails(f, [otherEmail, ownerEmail])
      expect(f.send).toHaveBeenCalledTimes(2)
      await notifyTakedownResolution(f.deps, { ...input, report: f.report })
      const after = await emails(f, [otherEmail, ownerEmail, reporterEmail])
      expect(after.filter(row => row.template === 'content_removed')).toEqual(before)
      expect(f.send).toHaveBeenCalledTimes(3)
      await isolated(f)
    } finally { await f.close() }
  })

  it('真实report排除本人，旧签名等价去重；随后null保留新作者责任而不改历史邮件', async () => {
    const f = await setup(backend)
    try {
      await notifyTakedownResolution(f.deps, { reportId: 'report', report: f.report, outcome: 'removed', owners })
      const before = await emails(f, [otherEmail, reporterEmail])
      await notifyTakedownResolved(f.deps, f.report, 'removed', owners)
      expect(await f.rows()).toEqual(before)
      expect(f.send).toHaveBeenCalledTimes(2)
      await notifyTakedownResolution(f.deps, { reportId: 'report', report: null, outcome: 'removed', owners })
      const after = await emails(f, [otherEmail, ownerEmail, reporterEmail])
      expect(after.filter(row => row.user_id !== 'owner' || row.template === 'takedown_resolved')).toEqual(before)
      await isolated(f)
    } finally { await f.close() }
  })

  it('匿名reporter同邮箱作者不新增排除，NULL语言沿既有en默认', async () => {
    const f = await setup(backend)
    try {
      await f.database.execute("UPDATE takedown_requests SET reporter_user_id=NULL,locale=NULL WHERE id='report'")
      await f.database.execute("UPDATE users SET locale=NULL WHERE id='owner'")
      const report = await f.database.first<TakedownRow>("SELECT * FROM takedown_requests WHERE id='report'")
      if (!report) throw new Error('Missing anonymous report')
      const before = await missingRefundSnapshot(f)
      await notifyTakedownResolution(f.deps, { reportId: 'report', report, outcome: 'removed', owners })
      await emails(f, [otherEmail, { ...ownerEmail, locale: 'en' }, { ...reporterEmail, user: null, locale: 'en' }])
      await isolated(f, before)
    } finally { await f.close() }
  })

  it('真实report与stableID不一致在best-effort外拒绝，零query/enqueue/send', async () => {
    const f = await setup(backend), log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(notifyTakedownResolution(f.deps, { reportId: 'different', report: f.report, outcome: 'removed', owners })).rejects.toThrow()
      expect(f.calls).toEqual({ query: 0, enqueue: 0 })
      expect(f.send).not.toHaveBeenCalled()
      expect(log).not.toHaveBeenCalled()
      expect(await missingRefundSnapshot(f)).toEqual(f.before)
    } finally { await f.close() }
  })

  it('实际收件人查询缺表错误按原对象stack日志隔离，零邮件且不改业务', async () => {
    const f = await setup(backend), log = vi.spyOn(console, 'error').mockImplementation(() => {})
    let renamed = false
    try {
      await f.database.execute('ALTER TABLE users RENAME TO notification_users_unavailable'); renamed = true
      await expect(notifyTakedownResolution(f.deps, { reportId: 'report', report: null, outcome: 'removed', owners })).resolves.toBeUndefined()
      expect(f.original()).toBeInstanceOf(Error)
      expect(f.stack()).toBeTruthy()
      expect(log).toHaveBeenCalledWith('notify takedown resolved failed', f.original())
      const original = f.original()
      expect(original instanceof Error ? original.stack : undefined).toBe(f.stack())
      expect(await f.rows()).toEqual([])
      expect(f.send).not.toHaveBeenCalled()
      await f.database.execute('ALTER TABLE notification_users_unavailable RENAME TO users'); renamed = false
      expect(await missingRefundSnapshot(f)).toEqual(f.before)
    } finally {
      if (renamed) await f.database.execute('ALTER TABLE notification_users_unavailable RENAME TO users')
      await f.close()
    }
  })

  it('第二作者真实入箱尾CHECK原对象日志，整批回滚/send0，不伪sent', async () => {
    const f = await setup(backend), log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      if (f.d1) {
        await f.database.execute('CREATE TABLE nullable_notification_guard(ok INTEGER CONSTRAINT nullable_notification_check CHECK(ok=1))')
        await f.database.execute("CREATE TRIGGER nullable_notification_reject BEFORE INSERT ON email_outbox WHEN NEW.to_email='other@example.com' BEGIN INSERT INTO nullable_notification_guard VALUES(0); END")
      } else await f.database.execute("ALTER TABLE email_outbox ADD CONSTRAINT nullable_notification_check CHECK(to_email<>'other@example.com')")
      await expect(notifyTakedownResolution(f.deps, { reportId: 'report', report: null, outcome: 'removed', owners })).resolves.toBeUndefined()
      expect(f.original()).toBeInstanceOf(Error)
      expect(f.stack()).toBeTruthy()
      expect(log).toHaveBeenCalledWith('email enqueue failed', ['content_removed:report:owner', 'content_removed:report:other'], f.original())
      const original = f.original()
      expect(original instanceof Error ? original.stack : undefined).toBe(f.stack())
      expect(await missingRefundSnapshot(f)).toEqual(f.before)
      expect(f.send).not.toHaveBeenCalled()
    } finally { await f.close() }
  })

  it('未配置保留真实skipped行和作者责任，不宣称发送成功', async () => {
    const f = await setup(backend)
    try {
      f.configured(false)
      await notifyTakedownResolution(f.deps, { reportId: 'report', report: null, outcome: 'removed', owners })
      const rows = await emails(f, [otherEmail, ownerEmail], 'skipped', 0)
      expect(rows.every(row => row.last_error === 'email_not_configured' && row.sent_at === null)).toBe(true)
      expect(f.send).not.toHaveBeenCalled()
      await isolated(f)
    } finally { await f.close() }
  })

  for (const permanent of [false, true]) it(`mailer故障持久${permanent ? 'failed' : 'pending'}，不伪sent或回滚主业务`, async () => {
    const f = await setup(backend), log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const error = permanent ? Object.assign(new Error('provider rejected'), { code: 'E_INVALID_ARGUMENT' }) : new Error('temporarily offline')
      f.failSend(error)
      await notifyTakedownResolution(f.deps, { reportId: 'report', report: null, outcome: 'removed', owners })
      const rows = await emails(f, [otherEmail, ownerEmail], permanent ? 'failed' : 'pending')
      expect(rows.every(row => row.sent_at === null && String(row.last_error).includes(error.message))).toBe(true)
      expect(f.send).toHaveBeenCalledTimes(2)
      expect(log.mock.calls.filter(call => call[0] === 'email failed')).toHaveLength(permanent ? 2 : 0)
      await isolated(f)
    } finally { await f.close() }
  })
})
