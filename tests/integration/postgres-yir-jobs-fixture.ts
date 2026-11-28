import type { VideoJobMessage } from '../../src/server/platform/queue'
import { outputWriterFromStorage } from '../../src/server/generations/output-download'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { S3Client } from '@aws-sdk/client-s3'
import { site } from '../../src/config/site'
import { createD1YirJobs } from '../../src/server/platform/d1-yir-jobs'
import { createPostgresYirJobs } from '../../src/server/platform/postgres-yir-jobs'
import { createS3Storage } from '../../src/server/platform/s3-storage'
import { createD1NotificationQueryStore, createPostgresNotificationQueryStore } from '../../src/server/platform/database/notification-query-store'
import { createD1EmailOutboxStore, createPostgresEmailOutboxStore } from '../../src/server/platform/database/email-outbox-store'
import { setupInitialSubmission } from './submission-initial-contract'

/** 从真实queued开始，所有服务商与SDK外发只到本例HTTP，不预写accepted。 */
export async function postgresYirFixture(backend: 'd1' | 'postgres' = 'postgres') {
  const h = await setupInitialSubmission(backend, true), style = site.styles[0], original = style.scene
  const calls: string[] = [], queued: number[] = [], scene = Buffer.from('scene-bytes'), movie = Buffer.from('yir-movie')
  let uploaded: Buffer | undefined, stored: Buffer | undefined, complete = false, drop = false, client: S3Client | undefined
  const key = 'outputs/owner/generation.mp4', expiry = Math.floor(Date.parse('2035-06-01T01:00:00Z') / 1000)
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://fixture.invalid'), path = url.pathname
      calls.push(`${request.method} ${path}`); response.setHeader('Connection', 'close')
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = Buffer.concat(chunks)
      if (path === `/${site.video.falModel}`) return response.end(JSON.stringify({ request_id: 'fal-remote',
        status_url: 'https://result.synthetic/fal-status', response_url: 'https://result.synthetic/fal-result' }))
      if (path === '/fal-status') return response.end('{"status":"COMPLETED"}')
      if (path === '/fal-result') return response.end('{"video":{"url":"https://result.synthetic/movie"}}')
      if (path === '/v1/tasks') return response.end('{"data":{"id":"nano-remote"}}')
      if (path === '/v1/tasks/nano-remote') return response.end(JSON.stringify({ data: { id: 'nano-remote', status: 'succeeded',
        outputs: [{ url: 'https://result.synthetic/movie' }], billing: { charged: '0.12' } } }))
      if (path === '/v1/images/generations') return response.end('{"id":"scene"}')
      if (path === '/v1/videos/generations') {
        if (drop) { request.socket.destroy(); return }
        return response.end('{"id":"video"}')
      }
      if (path === '/v1/files') return response.end('{"files":[{"id":"file"}]}')
      if (path === '/v1/files/file/complete') { complete = true; return response.end('{}') }
      if (path === '/v1/files/file') return response.end(JSON.stringify({ id: 'file', object: 'file', name: 'scene-generation.png',
        media_type: 'image/png', size: scene.length, expires_at: expiry, status: complete ? 'ready' : 'pending_upload',
        upload: complete ? undefined : { type: 'multipart', expires_at: expiry - 300,
          parts: [{ part_number: 1, size: scene.length, url: 'https://upload.synthetic/part?signature=synthetic' }] } }))
      if (path === '/part') {
        if (request.headers.authorization) throw new Error('Gateway credentials leaked to upload')
        uploaded = body; return response.end()
      }
      if (path === '/scene') { response.setHeader('Content-Type', 'image/png'); return response.end(scene) }
      if (path === '/movie') { response.setHeader('Content-Length', movie.length); return response.end(movie) }
      if (/^\/v1\/jobs\/(scene|video)\/status$/.test(path)) return response.end('{"status":"succeeded"}')
      if (/^\/v1\/jobs\/(scene|video)$/.test(path)) {
        const image = path.endsWith('/scene')
        return response.end(JSON.stringify({ id: image ? 'scene' : 'video', status: 'succeeded',
          result: { availability: 'available', files: [{ url: `https://result.synthetic/${image ? 'scene' : 'movie'}`,
            media_type: image ? 'image/png' : 'video/mp4' }] }, billing: { status: 'settled', total_charged_by_yir: 0 } }))
      }
      if (path === `/bucket/${key}` && request.method === 'PUT') {
        if (!request.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ')) throw new Error('Missing SDK signature')
        stored = body; response.setHeader('ETag', '"fixture"'); return response.end()
      }
      throw new Error('Unexpected isolated full Yir request')
    })().catch(error => response.destroy(error))
  })
  async function close() {
    Object.assign(style, { scene: original }); client?.destroy()
    const done = server.listening ? new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) : Promise.resolve()
    server.closeAllConnections(); try { await done } finally { await h.close() }
  }
  try {
    Object.assign(style, { scene: { frame: 'scene.png', prompt: 'Frozen scene' } })
    await h.database.execute(`UPDATE generations SET template_id=${h.d1 ? "?" : "$1"},duration_id=${h.d1 ? "?" : "$2"} WHERE id='generation'`, [style.id, site.durations[0].id])
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing Yir HTTP port')
    const origin = `http://127.0.0.1:${address.port}`
    const transport: typeof fetch = (input, init) => {
      const url = new URL(String(input))
      const gateway = url.origin === 'https://gateway.yir.ai' && /^\/v1\/(?:images\/generations|videos\/generations|files(?:\/file(?:\/complete)?)?|jobs\/(?:scene|video)(?:\/status)?)$/.test(url.pathname)
      const result = url.origin === 'https://result.synthetic' && ['/scene', '/movie', '/fal-status', '/fal-result'].includes(url.pathname)
      const upload = url.href === 'https://upload.synthetic/part?signature=synthetic'
      const fal = url.origin === 'https://queue.fal.run' && url.pathname === `/${site.video.falModel}`
      const nano = url.origin === 'https://api.nanoapi.ai' && ['/v1/tasks', '/v1/tasks/nano-remote'].includes(url.pathname) && !url.search
      if ((!gateway && !result && !upload && !fal && !nano) || url.hash) throw new Error('Blocked full Yir destination')
      return fetch(new URL(url.pathname + url.search, origin), init)
    }
    client = new S3Client({ endpoint: origin, region: 'us-east-1', forcePathStyle: true, maxAttempts: 1,
      requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
      credentials: { accessKeyId: 'synthetic-only', secretAccessKey: 'synthetic-only' } })
    const options = { writer: outputWriterFromStorage(createS3Storage(client, 'bucket')), config: { SITE_URL: 'https://yir.synthetic', SESSION_SECRET: 'synthetic-session' },
      yirKey: 'synthetic-yir', transport, outputTransport: transport, storage: createS3Storage(client, 'bucket'),
      queue: { async enqueue(_message: VideoJobMessage, delay?: number) { queued.push(delay ?? 0) } },
      notifications: { query: h.d1 ? createD1NotificationQueryStore(h.d1) : createPostgresNotificationQueryStore(h.pool!),
        email: { store: h.d1 ? createD1EmailOutboxStore(h.d1) : createPostgresEmailOutboxStore(h.pool!), config: () => null }, adminEmails: () => [], chat: async () => {} } }
    const jobs = h.d1 ? createD1YirJobs({ ...options, db: h.d1 }) : createPostgresYirJobs({ ...options, pool: h.pool! })
    return { h, jobs, calls, queued, close, scene, movie,
      resources: { options, storage: createS3Storage(client, 'bucket'), transport,
        config: { SITE_URL: 'https://yir.synthetic', SESSION_SECRET: 'synthetic-session' } },
      uploaded: () => uploaded, stored: () => stored,
      dropVideo() { drop = true }, removeScene() { Object.assign(style, { scene: null }) } }
  } catch (error) { await close(); throw error }
}
