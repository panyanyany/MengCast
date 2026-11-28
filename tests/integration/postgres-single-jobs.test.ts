import { createServer } from 'node:http'
import { once } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { S3Client } from '@aws-sdk/client-s3'
import { site } from '../../src/config/site'
import { createPostgresSingleJobs } from '../../src/server/platform/postgres-single-jobs'
import { createS3Storage } from '../../src/server/platform/s3-storage'
import { createNanoapiProvider } from '../../src/server/video/nanoapi'
import { createYirProvider } from '../../src/server/video/yir'
import { createPostgresNotificationQueryStore } from '../../src/server/platform/database/notification-query-store'
import { createPostgresEmailOutboxStore } from '../../src/server/platform/database/email-outbox-store'
import { setupInitialSubmission } from './submission-initial-contract'

afterEach(() => vi.unstubAllGlobals())

for (const providerId of ['nanoapi', 'yir'] as const) it(`PG ${providerId}具体single装配不借global运输，重投仅轮询并实际SDK完成`, async () => {
  const h = await setupInitialSubmission('postgres', false), calls: string[] = [], queued: number[] = []
  let stored: Buffer | undefined, client: S3Client | undefined
  const key = 'outputs/owner/generation.mp4', bytes = Buffer.from('actual-generic-single-output')
  const server = createServer((request, response) => {
    void (async () => {
      const path = new URL(request.url ?? '/', 'http://fixture.invalid').pathname
      calls.push(`${request.method} ${path}`); response.setHeader('Connection', 'close')
      if (path === '/output') { response.setHeader('Content-Length', bytes.length); return response.end(bytes) }
      if (path === `/bucket/${key}` && request.method === 'PUT') {
        if (!request.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ')) throw new Error('Missing SDK signature')
        const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk))
        stored = Buffer.concat(chunks); response.setHeader('ETag', '"fixture"'); return response.end()
      }
      request.resume()
      if (request.method === 'POST') return response.end(JSON.stringify(providerId === 'nanoapi' ? { data: { id: 'remote' } } : { id: 'remote' }))
      const job = { id: 'remote', status: 'succeeded', outputs: [{ url: 'https://single.synthetic/output' }],
        result: { availability: 'available', files: [{ url: 'https://single.synthetic/output', media_type: 'video/mp4' }] },
        billing: providerId === 'yir' ? { status: 'settled', total_charged_by_yir: '0.12' } : { charged: '0.12' } }
      return response.end(JSON.stringify(providerId === 'nanoapi' ? { data: job } : job))
    })().catch(error => response.destroy(error))
  })
  try {
    const style = site.styles[0], duration = site.durations[0]
    expect(style.scene).toBeNull()
    await h.database.execute('UPDATE generations SET provider=$1,template_id=$2,duration_id=$3 WHERE id=$4',
      [providerId, style.id, duration.id, 'generation'])
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing own HTTP port')
    const origin = `http://127.0.0.1:${address.port}`, actual = globalThis.fetch
    const allowed = new Set(['https://api.nanoapi.ai/v1/tasks', 'https://api.nanoapi.ai/v1/tasks/remote',
      'https://gateway.yir.ai/v1/videos/generations', 'https://gateway.yir.ai/v1/jobs/remote/status?wait=0',
      'https://gateway.yir.ai/v1/jobs/remote', 'https://single.synthetic/output'])
    const transport: typeof fetch = (input, init) => {
      const url = new URL(String(input)); if (!allowed.has(url.href)) throw new Error('Blocked single transport')
      return actual(new URL(url.pathname + url.search, origin), init)
    }
    // 注入运输必须覆盖状态GET；全局替身只报错，不把漏注入悄悄桥接成本机成功。
    vi.stubGlobal('fetch', () => { throw new Error('Unexpected global provider transport') })
    const config = { SITE_URL: 'https://single.synthetic', SESSION_SECRET: 'synthetic-session-key' }
    const provider = providerId === 'nanoapi' ? createNanoapiProvider({ NANOAPI_API_KEY: 'synthetic' }, transport)
      : createYirProvider({ ...config, YIR_API_KEY: 'synthetic' }, transport)
    client = new S3Client({ endpoint: origin, region: 'us-east-1', forcePathStyle: true, maxAttempts: 1,
      requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
      credentials: { accessKeyId: 'synthetic-only', secretAccessKey: 'synthetic-only' } })
    const jobs = createPostgresSingleJobs({ pool: h.pool!, config, providerId, provider,
      storage: createS3Storage(client, 'bucket'), outputTransport: transport,
      queue: { async enqueue(_message, delay) { queued.push(delay ?? 0) } },
      notifications: { query: createPostgresNotificationQueryStore(h.pool!),
        email: { store: createPostgresEmailOutboxStore(h.pool!), config: () => null }, adminEmails: () => [], chat: async () => {} } })
    expect(await jobs.submit('generation')).toBe('polled')
    const accepted = await h.database.first("SELECT phase,raw_body,request_id FROM generation_submissions WHERE generation_id='generation'")
    expect(accepted).toMatchObject({ phase: 'accepted', request_id: 'remote' })
    const submitted = [...calls]
    expect(await jobs.submit('generation')).toBe('polled'); expect(calls).toEqual(submitted); expect(queued).toEqual(providerId === 'nanoapi' ? [30, 30] : [20, 20])
    expect(await jobs.poll('generation')).toBe('succeeded'); expect(stored).toEqual(bytes)
    expect(await h.database.first("SELECT status,provider_cost_cents,output_r2_key FROM generations WHERE id='generation'"))
      .toEqual({ status: 'succeeded', provider_cost_cents: 12, output_r2_key: key })
    expect(await h.database.query('SELECT template,status FROM email_outbox')).toEqual([{ template: 'generation_succeeded', status: 'skipped' }])
    const completed = [...calls]
    expect(await jobs.poll('generation')).toBe('ineligible'); expect(calls).toEqual(completed)
    expect(calls.filter(call => call.startsWith('POST'))).toHaveLength(1)
  } finally {
    client?.destroy()
    const done = server.listening ? new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) : Promise.resolve()
    server.closeAllConnections(); try { await done } finally { await h.close() }
  }
})
