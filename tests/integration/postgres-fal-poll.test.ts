import { randomUUID, createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import Redis from 'ioredis'
import { Queue } from 'bullmq'
import { S3Client } from '@aws-sdk/client-s3'
import { expect, it } from 'vitest'
import { site } from '../../src/config/site'
import { createPostgresSingleJobs } from '../../src/server/platform/postgres-single-jobs'
import { createFalProvider } from '../../src/server/video/fal'
import { createBullMqWorker } from '../../src/server/platform/bullmq-worker'
import { createBullMqQueue } from '../../src/server/platform/bullmq-queue'
import { createApiRedis } from '../../src/server/platform/redis-api'
import { createS3Storage } from '../../src/server/platform/s3-storage'
import { createPostgresNotificationQueryStore } from '../../src/server/platform/database/notification-query-store'
import { createPostgresEmailOutboxStore } from '../../src/server/platform/database/email-outbox-store'
import { postChatMessage } from '../../src/server/chat-notify'
import type { VideoJobMessage } from '../../src/server/platform/queue'
import { integrationTargets } from '../../vitest.integration.config'
import { setupInitialSubmission } from './submission-initial-contract'

/** 原生PG准入、同一真实consumer及SDK对象HTTP；所有网络只去本例随机端口。 */
async function fixture() {
  const h = await setupInitialSubmission('postgres', false)
  const prefix = `pg-fal-poll-${randomUUID()}`, config = { SITE_URL: 'https://fixture.example', SESSION_SECRET: 'fixture-session-key' }
  const client = new Redis(integrationTargets(process.env).redisUrl, { maxRetriesPerRequest: null })
  const api = createApiRedis(integrationTargets(process.env).redisUrl)
  const queue = new Queue<VideoJobMessage>('video', { prefix, connection: client })
  const completed: { id: string; generationId: string; kind: string }[] = []
  const failed: { id: string; generationId: string; kind: string; error: Error }[] = []
  const errors: Error[] = [], requests: string[] = [], posts: string[] = [], endpoints: string[] = []
  const bytes = Buffer.from('actual-sdk-fal-poll-output'), key = 'outputs/owner/generation.mp4'
  let stored: Buffer | undefined, origin = ''
  let signedPuts = 0
  client.on('error', error => errors.push(error)); queue.on('error', error => errors.push(error))
  const server = createServer((request, response) => {
    void (async () => {
      requests.push(`${request.method} ${request.url?.split('?')[0]}`)
      response.setHeader('Connection', 'close')
      const path = new URL(request.url ?? '/', 'http://fixture.invalid').pathname
      if (request.method === 'POST' && path === '/submit') {
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.from(chunk))
        posts.push(Buffer.concat(chunks).toString())
        return response.end(JSON.stringify({ request_id: 'remote', status_url: 'https://fixture.invalid/status', response_url: 'https://fixture.invalid/result' }))
      }
      if (path === '/status' && request.method === 'GET') return response.end(JSON.stringify({ status: 'COMPLETED' }))
      if (path === '/result' && request.method === 'GET') return response.end(JSON.stringify({ video: { url: `${origin}/output.mp4` } }))
      if (path === '/output.mp4' && request.method === 'GET') {
        response.setHeader('Content-Length', bytes.length); return response.end(bytes)
      }
      if (path === `/bucket/${key}` && request.method === 'PUT') {
        if (!request.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ')) throw new Error('Missing actual SDK signature')
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.from(chunk))
        stored = Buffer.concat(chunks); signedPuts++
        response.setHeader('ETag', '"fixture-etag"'); return response.end()
      }
      if (path === `/bucket/${key}` && request.method === 'GET' && stored) {
        response.setHeader('Content-Length', stored.length); response.setHeader('Content-Type', 'video/mp4')
        response.setHeader('ETag', '"fixture-etag"'); return response.end(stored)
      }
      if (path === '/chat' && request.method === 'POST') { request.resume(); return response.end('{}') }
      throw new Error('Unexpected isolated HTTP request')
    })().catch(error => {
      const failure = error instanceof Error ? error : new Error('Unexpected fixture failure', { cause: error })
      errors.push(failure); response.destroy(failure)
    })
  })
  const sockets = new Set<import('node:net').Socket>()
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  let worker: ReturnType<typeof createBullMqWorker> | undefined, s3: S3Client | undefined
  /** 只清本随机prefix；即使断言失败也关闭consumer、SDK和所有自有socket。 */
  async function close() {
    try { await worker?.close(); await queue.obliterate({ force: true }) }
    finally {
      try { await queue.close() }
      finally {
        try { await api.close() }
        finally {
          client.disconnect(); s3?.destroy()
          const closed = server.listening ? new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) : Promise.resolve()
          for (const socket of sockets) socket.destroy()
          try { await closed } finally { await h.close() }
        }
      }
    }
  }
  try {
    const style = site.styles[0], duration = site.durations[0]
    await h.database.execute('UPDATE generations SET template_id=$1,duration_id=$2 WHERE id=$3', [style.id, duration.id, 'generation'])
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing isolated HTTP port')
    origin = `http://127.0.0.1:${address.port}`
    const transport: typeof fetch = async (endpoint, init) => {
      const url = new URL(typeof endpoint === 'string' ? endpoint : endpoint instanceof URL ? endpoint.href : endpoint.url)
      endpoints.push(url.href)
      if (url.origin === 'https://queue.fal.run' && url.pathname === `/${site.video.falModel}` && init?.method === 'POST') return fetch(`${origin}/submit`, init)
      if (url.origin === 'https://fixture.invalid' && ['/status', '/result', '/chat'].includes(url.pathname)) return fetch(`${origin}${url.pathname}`, init)
      if (url.href === `${origin}/output.mp4`) return fetch(url, init)
      throw new Error('Unexpected Fal transport destination')
    }
    s3 = new S3Client({ endpoint: origin, region: 'us-east-1', forcePathStyle: true, maxAttempts: 1,
      requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
      credentials: { accessKeyId: 'synthetic-only', secretAccessKey: 'synthetic-only' } })
    const storage = createS3Storage(s3, 'bucket'), producer = createBullMqQueue(api, { queueName: 'video', prefix })
    const { submit, poll } = createPostgresSingleJobs({ pool: h.pool!, config, providerId: 'fal',
      provider: createFalProvider({ FAL_KEY: 'synthetic-only' }, transport), storage, queue: producer, outputTransport: transport,
      notifications: { query: createPostgresNotificationQueryStore(h.pool!),
        email: { store: createPostgresEmailOutboxStore(h.pool!), config: () => null },
        adminEmails: () => [], chat: text => postChatMessage('https://fixture.invalid/chat', text, transport) } })
    worker = createBullMqWorker(client, { queueName: 'video', prefix, onError: error => errors.push(error),
      async process(message) {
        if (message.kind === 'submit') await submit(message.generationId)
        else {
          const result = await poll(message.generationId)
          if (result === 'legacy') throw new Error('PG Fal poll requires persistent submission history')
        }
      } })
    worker.on('completed', job => completed.push({ id: job.id!, generationId: job.data.generationId, kind: job.data.kind }))
    worker.on('failed', (job, error) => { if (job) failed.push({ id: job.id!, generationId: job.data.generationId, kind: job.data.kind, error }) })
    await worker.waitUntilReady(); await queue.waitUntilReady()
    const states = ['wait', 'active', 'completed', 'failed', 'delayed'] as const
    const jobs = () => queue.getJobs([...states])
    /** 门对应实际新job.id、generation和kind；失败事件立即报原错误，不拿旧重试充数。 */
    async function finished(id: string, kind: VideoJobMessage['kind']) {
      await expect.poll(() => completed.some(event => event.id === id && event.kind === kind && event.generationId === 'generation')
        || failed.some(event => event.id === id && event.kind === kind && event.generationId === 'generation'), { timeout: 30_000 }).toBe(true)
      const failure = failed.find(event => event.id === id && event.kind === kind && event.generationId === 'generation')
      if (failure) throw failure.error
    }
    async function newJob(kind: VideoJobMessage['kind'], seen: Set<string | undefined>) {
      let id: string | undefined
      await expect.poll(async () => {
        id = (await jobs()).find(job => !seen.has(job.id) && job.data.kind === kind && job.data.generationId === 'generation')?.id
        return id
      }, { timeout: 5_000 }).toBeDefined()
      if (!id) throw new Error('Missing actual queued job ID')
      return id
    }
    return { h, config, bytes, storage, key, posts, endpoints, requests, errors, queue, close,
      signedPuts: () => signedPuts,
      /** 不人工发送首个poll：等待submit实际自动入队的20秒poll由同consumer处理。 */
      async cycle() {
        const seen = new Set((await jobs()).map(job => job.id))
        await producer.enqueue({ kind: 'submit', generationId: 'generation' })
        await finished(await newJob('submit', seen), 'submit')
        const pollId = await newJob('poll', seen)
        const job = await queue.getJob(pollId)
        expect(job?.opts.delay).toBe(20_000)
        await finished(pollId, 'poll')
      },
      async repeatPoll() {
        const seen = new Set((await jobs()).map(job => job.id))
        await producer.enqueue({ kind: 'poll', generationId: 'generation' })
        await finished(await newJob('poll', seen), 'poll')
      },
    }
  } catch (error) { await close(); throw error }
}

it('实际PG+同BullMQ消费者submit自动poll→SDK HTTP对象→原生完成通知，重复终态零外发', async () => {
  const f = await fixture()
  try {
    const style = site.styles[0], duration = site.durations[0], source = style.sources[duration.id]
    if (!source) throw new Error('Fixture requires configured source')
    const exp = Math.floor(Date.parse('2035-06-01T00:00:00.000Z') / 1000) + 7200
    const sig = createHmac('sha256', f.config.SESSION_SECRET).update(`upload:upload:owner:${exp}`).digest('base64url')
    const raw = JSON.stringify({ video_url: `https://fixture.example/media/templates/${source}`,
      image_url: `https://fixture.example/media/uploads/upload:owner?exp=${exp}&sig=${sig}`, resolution: site.video.resolution })
    const token = createHmac('sha256', f.config.SESSION_SECRET).update('job:generation').digest('base64url')
    const endpoint = `https://queue.fal.run/${site.video.falModel}?fal_webhook=${encodeURIComponent(`https://fixture.example/api/webhooks/fal?gen=generation&token=${token}`)}`
    await f.cycle()
    expect(f.posts).toEqual([raw]); expect(f.endpoints[0]).toBe(endpoint)
    expect(await f.h.database.first("SELECT phase,request_id,raw_body FROM generation_submissions WHERE generation_id='generation'"))
      .toEqual({ phase: 'accepted', request_id: 'remote', raw_body: raw })
    expect(await f.h.database.first("SELECT status,output_r2_key,attempts,refunded,provider_cost_cents FROM generations WHERE id='generation'"))
      .toEqual({ status: 'succeeded', output_r2_key: f.key, attempts: 1, refunded: 0,
        provider_cost_cents: Math.round(((5 * site.video.sourceFps) / 16) * site.video.costCentsPerVideoSecond) })
    expect(await f.h.read({ userId: 'owner', orderId: 'missing', generationId: 'generation' })).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
    expect(await f.h.database.query("SELECT delta FROM credit_ledger WHERE reason='generation_refund'")).toEqual([])
    const object = await f.storage.get(f.key)
    if (!object) throw new Error('Missing actual SDK object')
    expect(object.contentType).toBe('video/mp4'); expect(object.size).toBe(f.bytes.length)
    expect(Buffer.from(await new Response(object.body).arrayBuffer())).toEqual(f.bytes)
    expect(f.signedPuts()).toBe(1)
    expect(await f.h.database.query('SELECT template,status FROM email_outbox')).toEqual([{ template: 'generation_succeeded', status: 'skipped' }])
    const requests = [...f.requests], endpoints = [...f.endpoints]
    await f.repeatPoll()
    expect(f.requests).toEqual(requests); expect(f.endpoints).toEqual(endpoints); expect(f.signedPuts()).toBe(1)
    expect(await f.h.database.query('SELECT template,status FROM email_outbox')).toEqual([{ template: 'generation_succeeded', status: 'skipped' }])
    expect(f.errors).toEqual([])
  } finally { await f.close() }
}, 60_000)
