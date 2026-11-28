import { randomUUID } from 'node:crypto'
import Redis from 'ioredis'
import { Queue, QueueEvents } from 'bullmq'
import { expect, it } from 'vitest'
import { integrationTargets } from '../../vitest.integration.config'
import { createBullMqDeadLetterWorker } from '../../src/server/platform/bullmq-dead-letter'
import { createPostgresVideoJobHandlers } from '../../src/server/platform/postgres-video-job-handlers'
import { createNativeNotifications } from '../../src/server/platform/native-notifications'
import { postgresYirFixture } from './postgres-yir-jobs-fixture'

/** 真Redis消费submit死信，实际具体服务决定恢复；队列前缀与schema均属本例。 */
async function fixture() {
  const f = await postgresYirFixture(), prefix = `paid-dlq-${randomUUID()}`, queued: number[] = [], errors: Error[] = [], reports: string[] = []
  const client = new Redis(integrationTargets(process.env).redisUrl, { maxRetriesPerRequest: null })
  client.on('error', error => errors.push(error))
  const queue = new Queue('video-dlq', { prefix, connection: client }), events = new QueueEvents('video-dlq', { prefix, connection: client })
  queue.on('error', error => errors.push(error)); events.on('error', error => errors.push(error))
  const notification = createNativeNotifications(f.h.pool!, { email: { siteUrl: 'http://localhost' }, adminEmails: '', chatWebhookUrl: undefined })
  const handlers = createPostgresVideoJobHandlers({ pool: f.h.pool!, ...f.resources, notifications: notification,
    video: { APP_ENV: 'development', VIDEO_PROVIDER: 'mock', SITE_URL: f.resources.config.SITE_URL, YIR_API_KEY: 'synthetic-yir' },
    queue: { async enqueue(_message, delay) { queued.push(delay ?? 0) } }, reportUnknown(id, provider) { reports.push(`${provider}:${id}`) } })
  const worker = createBullMqDeadLetterWorker(client, { pool: f.h.pool!, notification, queueName: 'video-dlq', prefix,
    onError: error => errors.push(error), restoreSubmission: handlers.restoreSubmission })
  async function close() {
    try { await worker.close(); await events.close(); await queue.obliterate({ force: true }) }
    finally { try { await queue.close() } finally { client.disconnect(); await f.close() } }
  }
  try {
    await Promise.all([queue.waitUntilReady(), events.waitUntilReady(), worker.waitUntilReady()])
    return { ...f, queued, errors, close, async deliver(kind: 'submit' | 'poll' = 'submit') {
      const job = await queue.add(kind, { kind, generationId: 'generation' })
      await job.waitUntilFinished(events, 5000); expect(await job.getState()).toBe('completed')
    } }
  } catch (error) { await close(); throw error }
}

it('accepted scene的submit死信仅恢复poll，不再付费或提前退款；重投同责任', async () => {
  const f = await fixture()
  try {
    await f.jobs.submit('generation'); const calls = [...f.calls]
    await f.deliver(); await f.deliver()
    expect(f.calls).toEqual(calls); expect(f.queued).toEqual([20, 20])
    expect(await f.h.database.first("SELECT status,refunded,provider_request_id FROM generations WHERE id='generation'"))
      .toEqual({ status: 'processing', refunded: 0, provider_request_id: 'scene' })
    expect(await f.h.database.query("SELECT * FROM credit_ledger WHERE reason='generation_refund'")).toEqual([])
    expect(await f.h.database.query('SELECT * FROM email_outbox')).toEqual([]); expect(f.errors).toEqual([])
  } finally { await f.close() }
})

it('video unknown的submit死信不能重新POST，保留原created等待终局', async () => {
  const f = await fixture()
  try {
    await f.jobs.submit('generation'); f.dropVideo(); await expect(f.jobs.poll('generation')).rejects.toBeInstanceOf(Error)
    const before = await f.h.database.first("SELECT created_at,refunded FROM generations WHERE id='generation'"), calls = [...f.calls]
    await f.deliver(); expect(f.calls).toEqual(calls)
    expect(await f.h.database.first("SELECT created_at,refunded FROM generations WHERE id='generation'")).toEqual(before)
    expect(await f.h.database.first("SELECT phase,request_id FROM generation_submissions WHERE stage='video' AND generation_id='generation'"))
      .toEqual({ phase: 'unknown', request_id: null })
    expect(f.errors).toEqual([])
  } finally { await f.close() }
})

for (const kind of ['submit', 'poll'] as const) it(`mock ${kind}死信保真实退款及唯一失败通知`, async () => {
  const f = await fixture()
  try {
    await f.h.database.execute("UPDATE generations SET provider='mock' WHERE id='generation'")
    await f.deliver(kind); await f.deliver(kind)
    expect(await f.h.database.first("SELECT status,refunded FROM generations WHERE id='generation'"))
      .toEqual({ status: 'failed', refunded: 1 })
    expect(await f.h.database.query("SELECT delta FROM credit_ledger WHERE reason='generation_refund'")).toEqual([{ delta: 10 }])
    expect(await f.h.database.query('SELECT template,status FROM email_outbox')).toEqual([{ template: 'generation_failed', status: 'skipped' }])
    expect(f.calls).toEqual([]); expect(f.errors).toEqual([])
  } finally { await f.close() }
})
