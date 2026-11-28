import { randomUUID, createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import Redis from 'ioredis'
import { Queue } from 'bullmq'
import { expect, it } from 'vitest'
import { site } from '../../src/config/site'
import { createSingleInitialSubmission } from '../../src/server/generations/single-initial-submission'
import { createFalProvider } from '../../src/server/video/fal'
import { createPostgresDatabase } from '../../src/server/platform/database/postgres'
import { createPostgresGenerationSubmissionStore } from '../../src/server/platform/database/postgres-generation-submission-store'
import { createPostgresGenerationStartStore } from '../../src/server/platform/database/postgres-generation-start-store'
import { createPostgresSubmissionReceiptStore } from '../../src/server/platform/database/postgres-submission-receipt-store'
import { createPostgresSubmissionUnknownStore } from '../../src/server/platform/database/postgres-submission-unknown-store'
import { createPostgresSubmissionApplicationStore } from '../../src/server/platform/database/postgres-submission-application-store'
import type { GenerationRow, UploadRow } from '../../src/server/domain/rows'
import { nowIso } from '../../src/server/util'
import { createBullMqWorker } from '../../src/server/platform/bullmq-worker'
import { createBullMqQueue } from '../../src/server/platform/bullmq-queue'
import { createApiRedis } from '../../src/server/platform/redis-api'
import { integrationTargets } from '../../vitest.integration.config'
import { setupInitialSubmission } from './submission-initial-contract'

/** 实际PG准入与三账，真实隔离Redis consumer，运输只能到本例HTTP端口。 */
async function fixture() {
  const h = await setupInitialSubmission('postgres', false)
  const prefix = `pg-fal-${randomUUID()}`, config = { SITE_URL: 'https://fixture.example', SESSION_SECRET: 'fixture-session-key' }
  const client = new Redis(integrationTargets(process.env).redisUrl, { maxRetriesPerRequest: null })
  const api = createApiRedis(integrationTargets(process.env).redisUrl)
  const queue = new Queue('video', { prefix, connection: client })
  const completed: { id: string; generationId: string; kind: string }[] = []
  const failed: { id: string; generationId: string; kind: string; error: Error }[] = []
  const errors: Error[] = [], captures: string[] = [], endpoints: string[] = []
  client.on('error', error => errors.push(error))
  queue.on('error', error => errors.push(error))
  let malformed = false
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    captures.push(Buffer.concat(chunks).toString())
    response.writeHead(202, { Connection: 'close', 'Content-Type': 'application/json' })
    response.end(malformed ? '{bad' : JSON.stringify({ request_id: 'remote', status_url: 'https://fixture.invalid/status', response_url: 'https://fixture.invalid/result' }))
  })
  const sockets = new Set<import('node:net').Socket>()
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  let worker: ReturnType<typeof createBullMqWorker> | undefined
  async function close() {
    try {
      await worker?.close()
      await queue.obliterate({ force: true })
    } finally {
      try { await queue.close(); await api.close() } finally {
        client.disconnect()
        const closed = server.listening
          ? new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
          : Promise.resolve()
        for (const socket of sockets) socket.destroy()
        try { await closed } finally { await h.close() }
      }
    }
  }
  try {
    const style = site.styles[0], duration = site.durations[0]
    await h.database.execute('UPDATE generations SET template_id=$1,duration_id=$2 WHERE id=$3', [style.id, duration.id, 'generation'])
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing isolated HTTP port')
    const transport: typeof fetch = async (endpoint, init) => {
      endpoints.push(String(endpoint))
      return fetch(`http://127.0.0.1:${address.port}/submit`, init)
    }
    const producer = createBullMqQueue(api, { queueName: 'video', prefix })
    const database = createPostgresDatabase(h.pool!)
    const submit = createSingleInitialSubmission({ config, providerId: 'fal', provider: createFalProvider({ FAL_KEY: 'synthetic-only' }, transport),
      readGeneration: id => database.first<GenerationRow>('SELECT * FROM generations WHERE id=$1', [id]),
      readUpload: id => database.first<UploadRow>('SELECT * FROM uploads WHERE id=$1', [id]),
      store: createPostgresGenerationSubmissionStore(h.pool!), start: createPostgresGenerationStartStore(h.pool!),
      receipt: createPostgresSubmissionReceiptStore(h.pool!), unknown: createPostgresSubmissionUnknownStore(h.pool!),
      application: createPostgresSubmissionApplicationStore(h.pool!), now: nowIso, newToken: randomUUID,
      enqueuePoll: id => producer.enqueue({ kind: 'poll', generationId: id }, 20) })
    worker = createBullMqWorker(client, { queueName: 'video', prefix, onError: error => errors.push(error),
      async process(message) {
        // 本叶只执行submit；poll运输可被观察，但不冒称实现poll业务。
        if (message.kind !== 'submit') return
        await submit(message.generationId)
      } })
    worker.on('completed', job => completed.push({ id: job.id!, generationId: job.data.generationId, kind: job.data.kind }))
    worker.on('failed', (job, error) => {
      if (job) failed.push({ id: job.id!, generationId: job.data.generationId, kind: job.data.kind, error })
    })
    await worker.waitUntilReady(); await queue.waitUntilReady()
    return { h, config, captures, endpoints, errors, failed, queue, close, malformed() { malformed = true },
      async send(failure = false, generationId = 'generation') {
        const states = ['wait', 'active', 'completed', 'failed', 'delayed'] as const
        const seen = new Set((await queue.getJobs([...states])).map(job => job.id))
        await producer.enqueue({ kind: 'submit', generationId })
        let id: string | undefined
        await expect.poll(async () => {
          id = (await queue.getJobs([...states])).find(job => !seen.has(job.id)
            && job.data.kind === 'submit' && job.data.generationId === generationId)?.id
          return id
        }, { timeout: 5_000 }).toBeDefined()
        await expect.poll(() => (failure ? failed : completed).some(event => event.id === id
          && event.kind === 'submit' && event.generationId === generationId), { timeout: 5_000 }).toBe(true)
      },
      plan: () => h.database.first<Record<string, unknown>>("SELECT * FROM generation_submissions WHERE generation_id='generation'"),
      row: () => h.database.first<Record<string, unknown>>("SELECT * FROM generations WHERE id='generation'"),
      async accounting() {
        return { users: await h.database.query('SELECT * FROM users ORDER BY id'),
          grants: await h.database.query('SELECT * FROM credit_grants ORDER BY id'),
          ledger: await h.database.query('SELECT * FROM credit_ledger ORDER BY id') }
      },
    }
  } catch (error) { await close(); throw error }
}

it('真实生产者和consumer唯一初次字节/扣费，重复accepted只补真实延迟poll', async () => {
  const f = await fixture()
  try {
    const before = await f.accounting(), style = site.styles[0], duration = site.durations[0]
    const source = style.sources[duration.id]
    if (!source) throw new Error('Fixture requires configured source')
    const exp = Math.floor(Date.parse('2035-06-01T00:00:00.000Z') / 1000) + 7200
    const sig = createHmac('sha256', f.config.SESSION_SECRET).update(`upload:upload:owner:${exp}`).digest('base64url')
    const body = JSON.stringify({ video_url: `https://fixture.example/media/templates/${source}`,
      image_url: `https://fixture.example/media/uploads/upload:owner?exp=${exp}&sig=${sig}`, resolution: site.video.resolution })
    const token = createHmac('sha256', f.config.SESSION_SECRET).update('job:generation').digest('base64url')
    const endpoint = `https://queue.fal.run/${site.video.falModel}?fal_webhook=${encodeURIComponent(`https://fixture.example/api/webhooks/fal?gen=generation&token=${token}`)}`
    await f.send()
    expect(f.endpoints).toEqual([endpoint])
    expect(f.captures).toEqual([body])
    expect(await f.plan()).toMatchObject({ phase: 'accepted', request_id: 'remote', raw_body: body })
    expect(await f.row()).toMatchObject({ status: 'processing', provider_request_id: 'remote', attempts: 1, refunded: 0 })
    expect((await f.h.read({ userId: 'owner', orderId: 'missing', generationId: 'generation' }))).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
    await f.send()
    expect(f.captures).toEqual([body]); expect(await f.accounting()).toEqual(before)
    const polls = await f.queue.getDelayed()
    expect(polls.map(job => job.data)).toEqual(Array.from({ length: 2 }, () => ({ kind: 'poll', generationId: 'generation' })))
    expect(polls.every(job => job.opts.delay === 20_000)).toBe(true)
    await f.send(false, 'missing')
    expect(f.captures).toEqual([body]); expect(f.errors).toEqual([])
  } finally { await f.close() }
}, 15_000)

it('真实apply数据库故障保accepted，当前style消失后经新运输消息恢复且零新增POST', async () => {
  const f = await fixture()
  try {
    const before = await f.accounting()
    await f.h.database.execute(`CREATE FUNCTION reject_apply() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.provider_request_id IS NOT NULL THEN RAISE EXCEPTION 'pg-fal-apply-rejected'; END IF; RETURN NEW; END $$`)
    await f.h.database.execute('CREATE TRIGGER reject_apply BEFORE UPDATE ON generations FOR EACH ROW EXECUTE FUNCTION reject_apply()')
    await f.send(true)
    expect(f.failed[0]?.error.message).toContain('pg-fal-apply-rejected')
    expect(await f.plan()).toMatchObject({ phase: 'accepted', request_id: 'remote' })
    await f.h.database.execute('DROP TRIGGER reject_apply ON generations')
    await f.h.database.execute("UPDATE generations SET template_id='gone' WHERE id='generation'")
    await f.send()
    expect(await f.row()).toMatchObject({ provider_request_id: 'remote', status: 'processing', attempts: 1 })
    expect(f.captures).toHaveLength(1); expect(await f.accounting()).toEqual(before)
  } finally { await f.close() }
}, 15_000)

it('真实HTTP解析失败unknown，完成另一运输消息也不重复POST或改变三账', async () => {
  const f = await fixture()
  try {
    const before = await f.accounting()
    f.malformed(); await f.send(true)
    expect(f.failed[0]?.error).toBeInstanceOf(SyntaxError)
    expect(await f.plan()).toMatchObject({ phase: 'unknown' })
    await f.send()
    expect(f.captures).toHaveLength(1); expect(await f.accounting()).toEqual(before)
  } finally { await f.close() }
}, 15_000)
