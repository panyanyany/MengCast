import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { Queue, QueueEvents, Worker } from 'bullmq'
import Redis from 'ioredis'
import { expect, it } from 'vitest'
import { integrationTargets } from '../../vitest.integration.config'
import { createBullMqDeadLetterWorker } from '../../src/server/platform/bullmq-dead-letter'
import { transferFailedVideoJob, videoDeadLetterId } from '../../src/server/platform/bullmq-failures'
import { createPostgresNotificationQueryStore } from '../../src/server/platform/database/notification-query-store'
import { createPostgresEmailOutboxStore } from '../../src/server/platform/database/email-outbox-store'
import { createPostgresCreditTransactions } from '../../src/server/platform/database/postgres-transactions'
import { createPostgresRefundStore } from '../../src/server/platform/database/postgres-refund-store'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { processPaymentEvent } from '../../src/server/orders'
import type { NotificationDependencies } from '../../src/server/notifications'
import { createBusinessHarness } from './business-harness'

const seed = { userId: 'owner', orderId: 'order', generationId: 'job' }
const message = { kind: 'poll', generationId: 'job' }

/** 真支付入账与原扣费建立退款资格；配置仅允许入箱，绝不伪造外部发信成功。 */
async function fixture() {
  const h = await createBusinessHarness('postgres')
  await h.seed(seed)
  await h.seed({ userId: 'other', orderId: 'other-order', generationId: 'other-job' })
  await h.database.execute("UPDATE users SET locale='zh' WHERE id='owner'")
  await processPaymentEvent({ store: createPaymentStore({ backend: 'postgres', pool: h.pool! }),
    refunds: createPostgresRefundStore(h.pool!), siteDomain: 'local', expectedProductId: () => null,
    referralCredits: async () => 0, notifyPaid: async () => {},
  }, 'mock', { kind: 'paid', eventId: 'event', eventType: 'paid', orderId: 'order', providerOrderId: null,
    providerPaymentId: 'payment', paidAmount: '1.00', paidCurrency: 'USD', paidAmountCents: 100 }, '{}')
  await createPostgresCreditTransactions(h.pool!).execute({ accountIds: ['owner'], steps: [{ kind: 'ledger',
    entry: { userId: 'owner', delta: -10, reason: 'generation', refId: 'job', idempotencyKey: 'generation:job' },
  }] })
  await h.database.execute("UPDATE generations SET status='processing' WHERE id='job'")
  const debit = await h.database.query<{ ledger_key: string; grant_id: string; amount: number }>("SELECT ledger_key,grant_id,amount FROM credit_allocations WHERE ledger_key='generation:job'")
  expect(debit).toHaveLength(1)
  expect(debit[0].amount).toBe(10)
  const prefix = `refund-${randomUUID()}`
  const client = new Redis(integrationTargets(process.env).redisUrl, { maxRetriesPerRequest: null })
  const queue = new Queue('video-dlq', { prefix, connection: client })
  const events = new QueueEvents('video-dlq', { prefix, connection: client })
  const errors: Error[] = []
  client.on('error', error => errors.push(error))
  queue.on('error', error => errors.push(error))
  events.on('error', error => errors.push(error))
  const originalErrors: unknown[] = []
  const observedStates: unknown[] = []
  const outbox = createPostgresEmailOutboxStore(h.pool!)
  const notification: NotificationDependencies = {
    query: createPostgresNotificationQueryStore(h.pool!), adminEmails: () => [], chat: async () => {},
    email: { store: { ...outbox, async enqueue(command) {
      try { return await outbox.enqueue(command) } catch (error) {
        originalErrors.push(error)
        observedStates.push(await h.read(seed))
        throw error
      }
    } }, config: () => ({ provider: 'resend', from: { email: 'from@example.com', name: 'fixture' }, siteUrl: 'https://fixture.example',
      mailer: { send: async () => { throw new Error('Unexpected immediate email delivery') } },
    }) },
  }
  const worker = createBullMqDeadLetterWorker(client, { pool: h.pool!, notification, queueName: 'video-dlq', prefix, onError: error => errors.push(error) })
  await Promise.all([queue.waitUntilReady(), events.waitUntilReady(), worker.waitUntilReady()])
  return { ...h, client, queue, events, worker, notification, prefix, debit, originalErrors, observedStates,
    async assertRefund() {
      expect(await h.read(seed)).toEqual({ balance: 10, ledger: 10, grants: 10, order: 'paid', generation: 'failed' })
      expect(await h.read({ userId: 'other', orderId: 'other-order', generationId: 'other-job' })).toEqual({ balance: 0, ledger: 0, grants: 0, order: 'pending', generation: 'queued' })
      expect(await h.database.first("SELECT status,refunded,error_code,error_message FROM generations WHERE id='job'"))
        .toEqual({ status: 'failed', refunded: 1, error_code: 'dead_letter', error_message: 'Queue message (poll) exhausted its retries' })
      expect(await h.database.query("SELECT delta,reason,ref_id,idempotency_key FROM credit_ledger WHERE user_id='owner' ORDER BY idempotency_key"))
        .toEqual([{ delta: -10, reason: 'generation', ref_id: 'job', idempotency_key: 'generation:job' },
          { delta: 10, reason: 'generation_refund', ref_id: 'job', idempotency_key: 'generation_refund:job' },
          { delta: 10, reason: 'purchase', ref_id: 'order', idempotency_key: 'order:order' }])
      expect(await h.database.query("SELECT ledger_key,grant_id,amount FROM credit_allocations WHERE ledger_key='generation:job'")).toEqual(debit)
      expect(await h.database.query("SELECT id,source,ref_id,amount,remaining FROM credit_grants WHERE user_id='owner'"))
        .toEqual([{ id: debit[0].grant_id, source: 'purchase', ref_id: 'order', amount: 10, remaining: 10 }])
      const rows = await h.database.query<Record<string, unknown>>('SELECT * FROM email_outbox')
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ dedupe_key: 'generation_failed:job', template: 'generation_failed', to_email: 'owner@example.com', user_id: 'owner', locale: 'zh', status: 'pending', attempts: 0 })
      expect(JSON.parse(String(rows[0].params))).toEqual({ generationId: 'job', credits: 10 })
    },
    async close() {
      try {
        await worker.close()
        await events.close()
        await queue.obliterate({ force: true })
      } finally {
        try { await queue.close() } finally {
          const ended = client.status === 'end' ? Promise.resolve() : once(client, 'end')
          client.disconnect()
          await ended
          await h.close()
        }
      }
      expect(errors).toEqual([])
    },
  }
}

it('真实normal失败移交DLQ后实际PG原路退款与持久入箱才completed', async () => {
  const f = await fixture()
  const source = new Queue('video', { prefix: f.prefix, connection: f.client })
  const events = new QueueEvents('video', { prefix: f.prefix, connection: f.client })
  const errors: Error[] = []
  const worker = new Worker('video', async () => { throw new Error('normal-failed') }, { prefix: f.prefix, connection: f.client })
  worker.on('error', error => errors.push(error))
  try {
    await events.waitUntilReady()
    const job = await source.add('poll', message, { attempts: 1, removeOnFail: false })
    await expect(job.waitUntilFinished(events, 3000)).rejects.toThrow('normal-failed')
    await transferFailedVideoJob(source, f.queue, job.id!)
    const target = await f.queue.getJob(videoDeadLetterId(source, job.id!))
    if (!target) throw new Error('Missing durable target')
    expect(target.opts).toMatchObject({ attempts: 4, backoff: { type: 'video', delay: 10000 } })
    await target.waitUntilFinished(f.events, 5000)
    await f.assertRefund()
    expect(await source.getJob(job.id!)).toBeUndefined()
    expect(await target.getState()).toBe('completed')
  } finally {
    try { await worker.close(); await events.close(); await source.obliterate({ force: true }); await source.close() } finally { await f.close() }
  }
  expect(errors).toEqual([])
})

it('两个不同运输ID并发及重投仅一笔退款、一条通知', async () => {
  const f = await fixture()
  const second = createBullMqDeadLetterWorker(f.client, { pool: f.pool!, notification: f.notification,
    queueName: 'video-dlq', prefix: f.prefix, onError: error => { throw error } })
  try {
    await second.waitUntilReady()
    const a = await f.queue.add('poll', message)
    const b = await f.queue.add('poll', message)
    await Promise.all([a.waitUntilFinished(f.events, 5000), b.waitUntilFinished(f.events, 5000)])
    const replay = await f.queue.add('poll', message)
    await replay.waitUntilFinished(f.events, 5000)
    await f.assertRefund()
  } finally { await second.close(); await f.close() }
})

it('真实PG首次入箱失败脱敏上报，重试补箱不重复退款', async () => {
  const f = await fixture()
  const failed: Error[] = []
  f.worker.on('failed', (_job, error) => failed.push(error))
  try {
    await f.database.execute('CREATE SEQUENCE dlq_insert_attempt')
    await f.database.execute(`CREATE FUNCTION reject_first_dlq_email() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF nextval('dlq_insert_attempt')=1 THEN RAISE EXCEPTION 'native_dlq_email_insert'; END IF; RETURN NEW; END $$`)
    await f.database.execute('CREATE TRIGGER reject_first_dlq_email BEFORE INSERT ON email_outbox FOR EACH ROW EXECUTE FUNCTION reject_first_dlq_email()')
    const job = await f.queue.add('poll', message, { attempts: 4, backoff: { type: 'video', delay: 1 }, removeOnFail: false })
    await job.waitUntilFinished(f.events, 5000)
    expect((await f.queue.getJob(job.id!))?.attemptsMade).toBe(2)
    expect(f.originalErrors).toHaveLength(1)
    expect(f.originalErrors[0]).toMatchObject({ message: 'native_dlq_email_insert', code: 'P0001' })
    expect(failed).toHaveLength(1)
    expect(failed[0].message).toMatch(/^PostgreSQL query failed \(P0001, /)
    expect(failed[0].stack).not.toContain('native_dlq_email_insert')
    expect(f.observedStates).toEqual([{ balance: 10, ledger: 10, grants: 10, order: 'paid', generation: 'failed' }])
    await f.assertRefund()
  } finally { await f.close() }
})

it('非法消息、missing和succeeded不误退款或产生失败通知', async () => {
  const f = await fixture()
  try {
    await f.database.execute("UPDATE generations SET status='succeeded' WHERE id='job'")
    const jobs = await Promise.all([f.queue.add('bad', { ...message, extra: true }),
      f.queue.add('missing', { kind: 'poll', generationId: 'missing' }), f.queue.add('succeeded', message)])
    await expect(jobs[0].waitUntilFinished(f.events, 3000)).rejects.toThrow('Invalid video job message')
    await Promise.all(jobs.slice(1).map(job => job.waitUntilFinished(f.events, 3000)))
    expect(await f.read(seed)).toEqual({ balance: 0, ledger: 0, grants: 0, order: 'paid', generation: 'succeeded' })
    expect(await f.database.query('SELECT * FROM email_outbox')).toEqual([])
    expect(await f.database.query("SELECT * FROM credit_ledger WHERE reason='generation_refund'")).toEqual([])
  } finally { await f.close() }
})
