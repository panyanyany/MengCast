import { notifyOrderPaid as workersNotifyOrderPaid, notifyContactMessage as workersNotifyContactMessage } from '../../src/server/platform/workers-notifications'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { notifyGenerationFinished, notifyOrderPaid, notifyTakedownCreated, notifyTakedownResolved, notifyContactMessage, type NotificationDependencies } from '../../src/server/notifications'
import { createD1NotificationQueryStore, createPostgresNotificationQueryStore } from '../../src/server/platform/database/notification-query-store'
import { createD1EmailOutboxStore, createPostgresEmailOutboxStore } from '../../src/server/platform/database/email-outbox-store'
import { createD1CreditTransactions } from '../../src/server/platform/database/d1-transactions'
import { createPostgresCreditTransactions } from '../../src/server/platform/database/postgres-transactions'
import { createD1GenerationFailureStore } from '../../src/server/platform/database/d1-generation-failure-store'
import { createPostgresGenerationFailureStore } from '../../src/server/platform/database/postgres-generation-failure-store'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { createD1RefundStore } from '../../src/server/platform/database/d1-refund-store'
import { createPostgresRefundStore } from '../../src/server/platform/database/postgres-refund-store'
import { processPaymentEvent } from '../../src/server/orders'
import type { Mailer, EmailConfig } from '../../src/server/email'
import { outputExpiresAt } from '../../src/server/retention'
import { site } from '../../src/config/site'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

afterEach(() => vi.restoreAllMocks())
const report = { id: 'report', reporter_email: 'reporter@example.com', reporter_user_id: 'owner', locale: 'zh', reason: 'copyright' as const, generation_id: 'job', due_at: '2026-11-01T00:00:00.000Z', receipt: true }
/** 原生支付入账再真实扣费，生成失败也经原子退款能力建立业务状态。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend), p = (i: number) => h.d1 ? '?' : `$${i}`
  await h.seed({ userId: 'owner', orderId: 'order', generationId: 'job' })
  await h.seed({ userId: 'other', orderId: 'other-order', generationId: 'other-job' })
  await h.database.execute("UPDATE users SET locale='zh' WHERE id='owner'")
  const payment = { store: createPaymentStore(h.d1 ? { backend: 'd1' as const, database: h.d1 } : { backend: 'postgres' as const, pool: h.pool! }),
    refunds: h.d1 ? createD1RefundStore(h.d1) : createPostgresRefundStore(h.pool!), siteDomain: 'local', expectedProductId: () => null,
    referralCredits: async () => 0, notifyPaid: async () => {} }
  await processPaymentEvent(payment, 'mock', { kind: 'paid', eventId: 'event', eventType: 'paid', orderId: 'order', providerOrderId: null,
    providerPaymentId: 'payment', paidAmount: '1.00', paidCurrency: 'USD', paidAmountCents: 100 }, '{}')
  const transactions = h.d1 ? createD1CreditTransactions(h.d1) : createPostgresCreditTransactions(h.pool!)
  await transactions.execute({ accountIds: ['owner'], steps: [{ kind: 'ledger', entry: { userId: 'owner', delta: -10, reason: 'generation', refId: 'job', idempotencyKey: 'generation:job' } }] })
  const failure = h.d1 ? createD1GenerationFailureStore(h.d1) : createPostgresGenerationFailureStore(h.pool!)
  const query = h.d1 ? createD1NotificationQueryStore(h.d1) : createPostgresNotificationQueryStore(h.pool!)
  const store = h.d1 ? createD1EmailOutboxStore(h.d1) : createPostgresEmailOutboxStore(h.pool!)
  const send = vi.fn(async (_message: Parameters<Mailer['send']>[0]) => ({ messageId: 'provider' })), chat = vi.fn(async (_text: string) => {})
  const config: EmailConfig = { mailer: { send }, from: { email: 'from@example.com', name: site.brandName }, siteUrl: 'https://fixture.example', provider: 'resend' }
  let configured = true, original: unknown
  const capture = async <T>(work: () => Promise<T>) => { try { return await work() } catch (error) { original = error; throw error } }
  const deps: NotificationDependencies = { query: { ...query,
    generationById: id => capture(() => query.generationById(id)), paidOrderById: id => capture(() => query.paidOrderById(id)),
    activeRecipient: id => capture(() => query.activeRecipient(id)),
  }, email: { store: { ...store, enqueue: command => capture(() => store.enqueue(command)) }, config: () => configured ? config : null },
    adminEmails: () => ['admin-a@example.com', 'admin-b@example.com'], chat }
  return { ...h, deps, send, chat, config, p, original: () => original, configure: (value: boolean) => { configured = value },
    fail: (code: string) => failure.fail({ generationId: 'job', code, message: 'fixture', now: '2026-10-27T12:00:00.000Z' }),
    rows: () => h.database.query<Record<string, unknown>>('SELECT * FROM email_outbox ORDER BY dedupe_key'),
    state: (status: string) => h.database.execute(`UPDATE users SET status=${p(1)} WHERE id='owner'`, [status]) }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}共用通知服务`, () => {
  it('生成成功原生入箱/发送，稳定key、locale、到期与site链接；并发重复仅一条记录', async () => {
    const h = await setup(backend)
    try {
      const completed = '2026-10-27T12:00:00.000Z'
      await h.database.execute(`UPDATE generations SET status='succeeded',completed_at=${h.p(1)} WHERE id='job'`, [completed])
      await Promise.all(Array.from({ length: 8 }, () => notifyGenerationFinished(h.deps, 'job')))
      const rows = await h.rows(); expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ dedupe_key: 'generation_succeeded:job', template: 'generation_succeeded', to_email: 'owner@example.com', user_id: 'owner', locale: 'zh', status: 'sent', attempts: 1 })
      expect(JSON.parse(String(rows[0].params))).toEqual({ generationId: 'job', expiresAt: outputExpiresAt(completed) })
      expect(h.send).toHaveBeenCalledTimes(1); expect(h.send.mock.calls[0][0].text).toContain('https://fixture.example')
      expect(h.send.mock.calls[0][0].from.name).toBe(site.brandName)
    } finally { await h.close() }
  })
  it('生成失败只退款且非静默码发送，queued/unrefunded/missing不发送，三账不变', async () => {
    const h = await setup(backend)
    try {
      await notifyGenerationFinished(h.deps, 'job'); await notifyGenerationFinished(h.deps, 'missing')
      await h.database.execute("UPDATE generations SET status='failed',error_code='provider_error' WHERE id='job'")
      await notifyGenerationFinished(h.deps, 'job'); expect(await h.rows()).toEqual([])
      await h.database.execute("UPDATE generations SET status='queued' WHERE id='job'"); await h.fail('provider_error')
      await notifyGenerationFinished(h.deps, 'job')
      const rows = await h.rows(); expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ dedupe_key: 'generation_failed:job', template: 'generation_failed', status: 'sent' })
      expect(JSON.parse(String(rows[0].params))).toEqual({ generationId: 'job', credits: 10 })
      const balance = await h.read({ userId: 'owner', orderId: 'order', generationId: 'job' })
      expect(balance.balance).toBe(10); expect(balance.balance).toBe(balance.grants); expect(balance.balance).toBe(balance.ledger)
    } finally { await h.close() }
  })
  for (const code of ['content_removed', 'enqueue_failed']) it(`${code}已真实退款仍不发失败邮件`, async () => {
    const h = await setup(backend)
    try { await h.fail(code); await notifyGenerationFinished(h.deps, 'job'); expect(await h.rows()).toEqual([]); expect(h.send).not.toHaveBeenCalled() }
    finally { await h.close() }
  })
  it('paid聊天独立失败保原错日志，active邮件继续；inactive仍聊天，pending/missing不聊天', async () => {
    const h = await setup(backend), log = vi.spyOn(console, 'error').mockImplementation(() => {}), error = new Error('chat unavailable')
    try {
      h.chat.mockRejectedValueOnce(error)
      await notifyOrderPaid(h.deps, 'order')
      expect(log).toHaveBeenCalledWith('notify order chat failed', error)
      expect(await h.rows()).toMatchObject([{ dedupe_key: 'order_paid:order', status: 'sent', locale: 'zh' }])
      expect(JSON.parse(String((await h.rows())[0].params))).toEqual({ orderId: 'order', credits: 10, amount: '$1.00' })
      expect(h.chat.mock.calls[0][0]).toContain('新付款 $1.00')
      await h.state('banned'); await notifyOrderPaid(h.deps, 'order')
      await notifyOrderPaid(h.deps, 'other-order'); await notifyOrderPaid(h.deps, 'missing')
      expect(h.chat).toHaveBeenCalledTimes(2); expect(h.send).toHaveBeenCalledTimes(1)
    } finally { await h.close() }
  })
  it('inactive生成不通知；未配置保留skipped记录，不能宣称外部已发送', async () => {
    const h = await setup(backend)
    try {
      await h.fail('provider_error'); await h.state('deleted'); await notifyGenerationFinished(h.deps, 'job')
      expect(await h.rows()).toEqual([])
      await h.state('active'); h.configure(false); await notifyGenerationFinished(h.deps, 'job')
      expect(await h.rows()).toMatchObject([{ status: 'skipped', last_error: 'email_not_configured' }]); expect(h.send).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
  it('举报receipt由调用方决定，管理员固定中文，resolved排除本人且重复owner稳定去重', async () => {
    const h = await setup(backend)
    try {
      await notifyTakedownCreated(h.deps, { ...report, receipt: false })
      expect(await h.rows()).toHaveLength(2)
      await notifyTakedownCreated(h.deps, report)
      expect(await h.rows()).toHaveLength(3)
      await notifyTakedownResolved(h.deps, report, 'removed', [{ userId: 'owner', videos: 1 }, { userId: 'other', videos: 2 }, { userId: 'other', videos: 2 }, { userId: 'missing', videos: 4 }])
      const rows = await h.rows(); expect(rows).toHaveLength(5)
      expect(rows.filter(r => r.template === 'admin_takedown').map(r => [r.dedupe_key, r.locale])).toEqual([
        ['admin_takedown:report:new:admin-a@example.com', 'zh'], ['admin_takedown:report:new:admin-b@example.com', 'zh']])
      expect(rows.find(r => r.template === 'content_removed')).toMatchObject({ dedupe_key: 'content_removed:report:other', to_email: 'other@example.com', user_id: 'other', locale: 'en', status: 'sent' })
      expect(rows.find(r => r.template === 'takedown_resolved')).toMatchObject({ to_email: 'reporter@example.com', locale: 'zh' })
      expect(rows.every(r => r.status === 'sent')).toBe(true); expect(h.send).toHaveBeenCalledTimes(5)
    } finally { await h.close() }
  })
  it('contact只管理员，不自动回复任意填入邮箱；事件重复发件箱不增加', async () => {
    const h = await setup(backend)
    try {
      const message = { id: 'message', email: 'arbitrary@example.com', topic: 'help', message: 'details' }
      await notifyContactMessage(h.deps, message); await notifyContactMessage(h.deps, message)
      const rows = await h.rows(); expect(rows).toHaveLength(2)
      expect(rows.map(r => [r.dedupe_key, r.to_email, r.locale, r.status])).toEqual([
        ['admin_contact:message:admin-a@example.com', 'admin-a@example.com', 'zh', 'sent'], ['admin_contact:message:admin-b@example.com', 'admin-b@example.com', 'zh', 'sent']])
      expect(JSON.parse(String(rows[0].params))).toEqual({ messageId: 'message', topic: 'help', email: 'arbitrary@example.com', message: 'details' })
      expect(h.send).toHaveBeenCalledTimes(2)
    } finally { await h.close() }
  })
  it('真实查询异常best effort原对象日志，不写假邮件或改变已提交支付', async () => {
    const h = await setup(backend), log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await h.database.execute('ALTER TABLE generations RENAME TO unavailable_generations')
      await expect(notifyGenerationFinished(h.deps, 'job')).resolves.toBeUndefined()
      expect(h.original()).toBeInstanceOf(Error); expect(log).toHaveBeenCalledWith('notify generation failed', h.original())
      expect((h.original() as Error).stack).toBeTruthy(); expect(await h.rows()).toEqual([])
      expect(await h.database.first("SELECT status FROM orders WHERE id='order'")).toEqual({ status: 'paid' })
    } finally { await h.close() }
  })
  it('真实入箱CHECK异常原对象日志且全批回滚，主业务不抛错或伪sent', async () => {
    const h = await setup(backend), log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      if (h.d1) {
        await h.database.execute('CREATE TABLE notification_guard(ok INTEGER CONSTRAINT notification_check CHECK(ok=1))')
        await h.database.execute("CREATE TRIGGER notification_reject BEFORE INSERT ON email_outbox WHEN NEW.to_email='admin-b@example.com' BEGIN INSERT INTO notification_guard(ok) VALUES(0); END")
      } else await h.database.execute("ALTER TABLE email_outbox ADD CONSTRAINT notification_check CHECK(to_email<>'admin-b@example.com')")
      await expect(notifyContactMessage(h.deps, { id: 'message', email: 'visitor@example.com', topic: 'help', message: 'details' })).resolves.toBeUndefined()
      expect(h.original()).toBeInstanceOf(Error); expect(log).toHaveBeenCalledWith('email enqueue failed', ['admin_contact:message:admin-a@example.com', 'admin_contact:message:admin-b@example.com'], h.original())
      expect((h.original() as Error).stack).toBeTruthy(); expect(await h.rows()).toEqual([]); expect(h.send).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
})
it('默认Workers真实装配查询/管理员/邮件，保持现有Env调用兼容', async () => {
  const h = await setup('d1')
  try {
    const env = { DB: h.d1, SITE_URL: h.config.siteUrl, EMAIL_FROM: h.config.from.email, EMAIL: h.config.mailer, ADMIN_EMAILS: 'Admin@Example.com' } as Env
    await workersNotifyOrderPaid(env, 'order')
    expect(await h.rows()).toMatchObject([{ dedupe_key: 'order_paid:order', status: 'sent' }]); expect(h.send).toHaveBeenCalledTimes(1)
    await workersNotifyContactMessage(env, { id: 'message', email: 'visitor@example.com', topic: 'help', message: 'details' })
    expect((await h.rows()).find(row => row.template === 'admin_contact')).toMatchObject({ dedupe_key: 'admin_contact:message:admin@example.com', to_email: 'admin@example.com', locale: 'zh', status: 'sent' })
    expect(h.send).toHaveBeenCalledTimes(2)
  } finally { await h.close() }
})
