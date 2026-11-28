import { createServer } from 'node:http'
import { once } from 'node:events'
import type { Socket } from 'node:net'
import { advanceYirScene, type YirSceneDependencies } from '../../src/server/generations/yir-scene-coordinator'
import { createYirProvider } from '../../src/server/video/yir'
import { createYirSceneProvider } from '../../src/server/video/yir-scene'
import { createD1VideoSubmissionStore } from '../../src/server/platform/database/d1-video-submission-store'
import { createPostgresVideoSubmissionStore } from '../../src/server/platform/database/postgres-video-submission-store'
import { createD1VideoSubmissionReceiptStore } from '../../src/server/platform/database/d1-submission-receipt-store'
import { createPostgresVideoSubmissionReceiptStore } from '../../src/server/platform/database/postgres-submission-receipt-store'
import { createD1VideoSubmissionUnknownStore } from '../../src/server/platform/database/d1-submission-unknown-store'
import { createPostgresVideoSubmissionUnknownStore } from '../../src/server/platform/database/postgres-submission-unknown-store'
import { createD1VideoSubmissionApplicationStore } from '../../src/server/platform/database/d1-video-submission-application-store'
import { createPostgresVideoSubmissionApplicationStore } from '../../src/server/platform/database/postgres-video-submission-application-store'
import { createD1GenerationPollStore } from '../../src/server/platform/database/d1-generation-poll-store'
import { createPostgresGenerationPollStore } from '../../src/server/platform/database/postgres-generation-poll-store'
import { sceneFileFixture, sceneBytes } from './scene-file-service-fixture'

/** 实际native scene/Files/stores，补只读scene与唯一video原HTTP；不是生产consumer完成门。 */
export async function coordinatorFixture(backend: 'd1' | 'postgres') {
  const f = await sceneFileFixture(backend), sockets = new Set<Socket>(), calls: string[] = [], queued: number[] = []
  let state = 'succeeded', amount: unknown = '0.07', drop = false
  const server = createServer((request, response) => {
    void (async () => {
      for await (const chunk of request) void chunk
      calls.push(`${request.method} ${request.url}`); response.setHeader('Connection', 'close')
      if (drop && request.method === 'POST') { request.socket.destroy(); return }
      if (request.url === '/v1/jobs/scene-remote/status?wait=0') { response.end(JSON.stringify({ status: state })); return }
      if (request.url === '/v1/jobs/scene-remote') { response.end(JSON.stringify({ id: 'scene-remote', status: 'succeeded',
        result: { availability: 'available', files: [{ url: 'https://coordinator.synthetic/scene', media_type: 'image/png' }] },
        billing: { status: 'settled', total_charged_by_yir: amount } })); return }
      if (request.url === '/scene') { response.setHeader('Content-Type', 'image/png'); response.end(sceneBytes); return }
      if (request.method === 'POST' && request.url === '/v1/videos/generations') { response.end('{"id":"video-remote"}'); return }
      response.statusCode = 404; response.end('{}')
    })().catch(() => response.destroy())
  })
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  async function close() {
    const done = server.listening ? new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) : Promise.resolve()
    for (const socket of sockets) socket.destroy()
    try { await done } finally { await f.close() }
  }
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing own HTTP port')
    const origin = `http://127.0.0.1:${address.port}`
    const transport: typeof fetch = (input, init) => {
      const url = new URL(String(input)), gateway = url.origin === 'https://gateway.yir.ai'
        && ['/v1/jobs/scene-remote','/v1/jobs/scene-remote/status','/v1/videos/generations'].includes(url.pathname)
      const scene = url.origin === 'https://coordinator.synthetic' && url.pathname === '/scene'
      if ((!gateway && !scene) || url.hash || (url.pathname.endsWith('/status') ? url.search !== '?wait=0' : !!url.search)) throw new Error('Blocked non-harness request')
      const target = new URL(url.pathname + url.search, origin); if (target.origin !== origin) throw new Error('Blocked non-harness origin')
      return fetch(target, init)
    }
    const config = { SITE_URL: 'https://frozen.example', YIR_API_KEY: 'synthetic-yir' }, execution = createYirProvider(config, transport)
    const store = f.h.d1 ? createD1VideoSubmissionStore(f.h.d1) : createPostgresVideoSubmissionStore(f.h.pool!)
    const poll = f.h.d1 ? createD1GenerationPollStore(f.h.d1) : createPostgresGenerationPollStore(f.h.pool!)
    const deps: YirSceneDependencies = { ...f.deps, poll, scene: createYirSceneProvider(config, transport),
      queue: { async enqueue(_message, delay) { queued.push(delay ?? 0) } }, video: { store, files: f.deps.store,
        provider: { files: f.deps.provider, executePreparedVideo: execution.executePreparedVideo },
        receipt: f.h.d1 ? createD1VideoSubmissionReceiptStore(f.h.d1) : createPostgresVideoSubmissionReceiptStore(f.h.pool!),
        unknown: f.h.d1 ? createD1VideoSubmissionUnknownStore(f.h.d1) : createPostgresVideoSubmissionUnknownStore(f.h.pool!),
        application: f.h.d1 ? createD1VideoSubmissionApplicationStore(f.h.d1) : createPostgresVideoSubmissionApplicationStore(f.h.pool!),
        now: f.deps.now, newToken: f.deps.newToken, async enqueuePoll() { queued.push(20) } } }
    return { ...f, deps, close, calls, queued, filesRun: f.run, run: () => advanceYirScene(deps, 'generation'),
      state(value: string) { state = value }, amount(value: unknown) { amount = value }, dropVideo() { drop = true } }
  } catch (error) { await close(); throw error }
}
