import { createServer } from 'node:http'
import { once } from 'node:events'
import { S3Client } from '@aws-sdk/client-s3'
import { createS3Storage } from '../../src/server/platform/s3-storage'
import { outputWriterFromStorage } from '../../src/server/generations/output-download'
import { pollYirVideo, type YirVideoPollDependencies } from '../../src/server/generations/yir-video-poll'
import { createYirVideoProvider } from '../../src/server/video/yir-video'
import { createD1GenerationCompletionStore, createPostgresGenerationCompletionStore } from '../../src/server/platform/database/generation-completion-store'
import { coordinatorFixture } from './yir-scene-coordinator-fixture'

/** 已通过真实scene/Files/video提交；本例再以实际SDK HTTP检验完成，不伪造accepted行。 */
export async function videoPollFixture(backend: 'd1' | 'postgres', fallback?: number) {
  const f = await coordinatorFixture(backend), calls: string[] = [], objects = new Map<string, Buffer>()
  let state = 'succeeded', amount: unknown = '0.11', origin = '', client: S3Client | undefined
  const bytes = Buffer.from('actual-yir-video-output'), key = 'outputs/owner/generation.mp4'
  const server = createServer((request, response) => {
    void (async () => {
      const path = new URL(request.url ?? '/', 'http://fixture.invalid').pathname
      calls.push(`${request.method} ${path}`); response.setHeader('Connection', 'close')
      if (path === '/v1/jobs/video-remote/status') return response.end(JSON.stringify({ status: state }))
      if (path === '/v1/jobs/video-remote') return response.end(JSON.stringify({ id: 'video-remote', status: 'succeeded',
        result: { availability: 'available', files: [{ url: 'https://video.synthetic/output', media_type: 'video/mp4' }] },
        billing: { status: 'settled', total_charged_by_yir: amount } }))
      if (path === '/output') { response.setHeader('Content-Length', bytes.length); return response.end(bytes) }
      if (path === `/bucket/${key}`) {
        if (!request.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ')) throw new Error('Missing actual SDK signature')
        if (request.method === 'PUT') {
          const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk))
          objects.set(key, Buffer.concat(chunks)); response.setHeader('ETag', '"fixture"'); return response.end()
        }
        if (request.method === 'DELETE') { objects.delete(key); response.statusCode = 204; return response.end() }
      }
      throw new Error('Unexpected isolated video HTTP')
    })().catch(error => response.destroy(error))
  })
  async function close() {
    client?.destroy()
    const done = server.listening ? new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) : Promise.resolve()
    server.closeAllConnections(); try { await done } finally { await f.close() }
  }
  try {
    if (fallback !== undefined) {
      const scene = await f.deps.submission.readInitial('generation')
      if (!scene?.continuation_body) throw new Error('Missing fixture continuation')
      await f.h.database.execute(`UPDATE generation_submissions SET continuation_body=${backend === 'postgres' ? '$1' : '?'} WHERE stage='scene'`,
        [JSON.stringify({ ...JSON.parse(scene.continuation_body), costs: { sceneCents: 7, videoCents: fallback } })])
    }
    await f.run()
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing HTTP port')
    origin = `http://127.0.0.1:${address.port}`
    const transport: typeof fetch = (input, init) => {
      const url = new URL(String(input))
      const job = url.origin === 'https://gateway.yir.ai' && ['/v1/jobs/video-remote', '/v1/jobs/video-remote/status'].includes(url.pathname)
      const output = url.href === 'https://video.synthetic/output'
      if ((!job && !output) || url.hash || (url.pathname.endsWith('/status') ? url.search !== '?wait=0' : !!url.search)) throw new Error('Blocked video transport')
      return fetch(new URL(url.pathname + url.search, origin), init)
    }
    client = new S3Client({ endpoint: origin, region: 'us-east-1', forcePathStyle: true, maxAttempts: 1,
      requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
      credentials: { accessKeyId: 'synthetic-only', secretAccessKey: 'synthetic-only' } })
    const storage = createS3Storage(client, 'bucket')
    const deps: YirVideoPollDependencies = { ...f.deps, video: f.deps.video.store,
      provider: createYirVideoProvider({ YIR_API_KEY: 'synthetic-yir' }, transport),
      completion: f.h.d1 ? createD1GenerationCompletionStore(f.h.d1) : createPostgresGenerationCompletionStore(f.h.pool!),
      writer: outputWriterFromStorage(storage), objects: storage, outputTransport: transport }
    return { ...f, close, deps, calls, objects, bytes, key, run: () => pollYirVideo(deps, 'generation'),
      state(value: string) { state = value }, amount(value: unknown) { amount = value } }
  } catch (error) { await close(); throw error }
}
