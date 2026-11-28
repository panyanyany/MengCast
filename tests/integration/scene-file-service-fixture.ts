import { createServer } from 'node:http'
import type { Socket } from 'node:net'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { expect } from 'vitest'
import { runSceneFile, type SceneFileDependencies } from '../../src/server/generations/scene-file-service'
import { createYirFilesProvider } from '../../src/server/video/yir-files'
import { createD1SceneFileStore } from '../../src/server/platform/database/d1-scene-file-store'
import { createPostgresSceneFileStore } from '../../src/server/platform/database/postgres-scene-file-store'
import { createD1GenerationSubmissionStore } from '../../src/server/platform/database/d1-generation-submission-store'
import { createPostgresGenerationSubmissionStore } from '../../src/server/platform/database/postgres-generation-submission-store'
import { createD1GenerationStartStore } from '../../src/server/platform/database/d1-generation-start-store'
import { createPostgresGenerationStartStore } from '../../src/server/platform/database/postgres-generation-start-store'
import { createD1SubmissionReceiptStore } from '../../src/server/platform/database/d1-submission-receipt-store'
import { createPostgresSubmissionReceiptStore } from '../../src/server/platform/database/postgres-submission-receipt-store'
import { createD1SubmissionApplicationStore } from '../../src/server/platform/database/d1-submission-application-store'
import { createPostgresSubmissionApplicationStore } from '../../src/server/platform/database/postgres-submission-application-store'
import { createD1GenerationPollStore } from '../../src/server/platform/database/d1-generation-poll-store'
import { createPostgresGenerationPollStore } from '../../src/server/platform/database/postgres-generation-poll-store'
import { createD1GenerationFailureStore } from '../../src/server/platform/database/d1-generation-failure-store'
import { createPostgresGenerationFailureStore } from '../../src/server/platform/database/postgres-generation-failure-store'
import { createD1NotificationQueryStore, createPostgresNotificationQueryStore } from '../../src/server/platform/database/notification-query-store'
import { createD1EmailOutboxStore, createPostgresEmailOutboxStore } from '../../src/server/platform/database/email-outbox-store'
import { initialPlan, setupInitialSubmission } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'

export const sceneBytes = new Uint8Array([0, 1, 255, 3, 4, 5, 6])
export const sceneHash = createHash('sha256').update(sceneBytes).digest('hex')
export const sceneContinuation = JSON.stringify({ stage: 'scene', generationId: 'generation', durationSeconds: 5,
  sourceVideoUrl: 'https://frozen.example/source', webhookUrl: 'https://frozen.example/callback', prompt: null,
  video: { model: 'frozen-model', resolution: 'frozen-resolution', prompt: 'frozen-prompt', routingOnly: null } })
/** 真实双库scene收据链+实际HTTP Files；只在测试调用方读取固定微小scene内容，不冒称生产下载器。 */
export async function sceneFileFixture(backend: 'd1' | 'postgres') {
  const h = await setupInitialSubmission(backend, true), sockets = new Set<Socket>()
  const captured: { method: string; path: string; body: Buffer; auth: string | undefined; key: string | string[] | undefined; type: string | undefined }[] = []
  let clock = '2035-06-01T00:00:04.000Z', state = 'pending_upload', drop = false, putFails = false, part = 'old'
  let registerHook: (() => Promise<void>) | undefined, getHook: (() => Promise<void>) | undefined, putHook: (() => Promise<void>) | undefined
  let error: unknown, stack: string | undefined, token = 0
  const expiry = Date.parse('2035-06-01T00:10:00.000Z') / 1000
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const method = request.method ?? '', path = request.url ?? ''
      captured.push({ method, path, body: Buffer.concat(chunks), auth: request.headers.authorization,
        key: request.headers['idempotency-key'], type: request.headers['content-type'] })
      response.setHeader('Connection', 'close')
      if (path === '/scene') { response.setHeader('Content-Type', 'image/png'); response.end(sceneBytes); return }
      if (method === 'POST' && path === '/v1/files') {
        await registerHook?.()
        if (drop) { request.socket.destroy(); return }
        response.statusCode = 201; response.end('{"files":[{"id":"file"}]}'); return
      }
      if (method === 'PUT') {
        await putHook?.(); response.statusCode = putFails ? 503 : 200; response.end('{}'); return
      }
      if (method === 'POST' && path === '/v1/files/file/complete') { state = 'ready'; response.end('{}'); return }
      if (method === 'GET' && path === '/v1/files/file') {
        await getHook?.(); response.end(JSON.stringify({ id: 'file', object: 'file', status: state,
          name: 'scene-generation.png', media_type: 'image/png', size: 7, expires_at: expiry,
          upload: state === 'pending_upload' ? { type: 'multipart', expires_at: expiry - 300,
            parts: [{ part_number: 1, size: 7, url: `https://upload.synthetic/part-${part}?signature=synthetic` }] } : undefined })); return
      }
      response.statusCode = 404; response.end('{}')
    })().catch(() => response.destroy())
  })
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  async function close() {
    const done = server.listening ? new Promise<void>((resolve, reject) => server.close(failure => failure ? reject(failure) : resolve())) : Promise.resolve()
    for (const socket of sockets) socket.destroy()
    try { await done } finally { await h.close() }
  }
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing own HTTP port')
    const origin = `http://127.0.0.1:${address.port}`
    const transport: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      const gateway = url.origin === 'https://gateway.yir.ai' && /^\/v1\/files(?:\/file(?:\/complete)?)?$/.test(url.pathname) && !url.search
      const upload = url.origin === 'https://upload.synthetic' && /^\/part-(?:old|new)$/.test(url.pathname) && url.search === '?signature=synthetic'
      const scene = url.origin === 'https://scene.synthetic' && url.pathname === '/scene' && !url.search
      if ((!gateway && !upload && !scene) || url.hash) throw new Error('Blocked non-harness request')
      const target = new URL(url.pathname + url.search, origin)
      if (target.origin !== origin) throw new Error('Blocked non-harness origin')
      try { return await fetch(target, init) } catch (failure) { error = failure; stack = failure instanceof Error ? failure.stack : undefined; throw failure }
    }
    const provider = createYirFilesProvider({ YIR_API_KEY: 'synthetic-yir' }, transport), identity = await provider.credentialIdentity()
    const submission = h.d1 ? createD1GenerationSubmissionStore(h.d1) : createPostgresGenerationSubmissionStore(h.pool!)
    const start = h.d1 ? createD1GenerationStartStore(h.d1) : createPostgresGenerationStartStore(h.pool!)
    const receipt = h.d1 ? createD1SubmissionReceiptStore(h.d1) : createPostgresSubmissionReceiptStore(h.pool!)
    const apply = h.d1 ? createD1SubmissionApplicationStore(h.d1) : createPostgresSubmissionApplicationStore(h.pool!)
    const now = '2035-06-01T00:00:01.000Z'
    expect((await submission.prepare({ ...initialPlan(true), auth_identity: identity, continuation_body: sceneContinuation })).kind).toBe('prepared')
    expect((await start.startPrepared({ generation_id: 'generation', stage: 'scene', plan_id: 'plan', claim_token: 'scene-token', now })).kind).toBe('started')
    expect((await receipt.recordReceipt({ generationId: 'generation', stage: 'scene', planId: 'plan', claimToken: 'scene-token', requestId: 'scene-remote', resultMeta: '{"stage":"scene"}', now })).kind).toBe('recorded')
    expect((await apply.applyAccepted({ generationId: 'generation', stage: 'scene', planId: 'plan', claimToken: 'scene-token', now })).kind).toBe('applied')
    const deps: SceneFileDependencies = { provider, submission,
      poll: h.d1 ? createD1GenerationPollStore(h.d1) : createPostgresGenerationPollStore(h.pool!),
      store: h.d1 ? createD1SceneFileStore(h.d1) : createPostgresSceneFileStore(h.pool!),
      failure: h.d1 ? createD1GenerationFailureStore(h.d1) : createPostgresGenerationFailureStore(h.pool!),
      notifications: { query: h.d1 ? createD1NotificationQueryStore(h.d1) : createPostgresNotificationQueryStore(h.pool!),
        email: { store: h.d1 ? createD1EmailOutboxStore(h.d1) : createPostgresEmailOutboxStore(h.pool!), config: () => null }, adminEmails: () => [], chat: async () => {} },
      async readSceneBytes(requestId, authIdentity) {
        expect(requestId).toBe('scene-remote'); expect(authIdentity).toBe(identity)
        const response = await transport('https://scene.synthetic/scene')
        return { bytes: new Uint8Array(await response.arrayBuffer()), mediaType: response.headers.get('Content-Type') ?? '' }
      }, now: () => clock, newToken: () => `files-token-${++token}` }
    const snapshot = async (): Promise<Record<string, Record<string, unknown>[]>> => ({ ...await recoveryStoreSnapshot(h),
      generation_submissions: await h.database.query('SELECT * FROM generation_submissions ORDER BY generation_id,stage'),
      generation_scene_files: await h.database.query('SELECT * FROM generation_scene_files ORDER BY generation_id') })
    return { h, deps, identity, captured, expiry, close, snapshot, run: () => runSceneFile(deps, 'generation'),
      dropRegister() { drop = true }, failPut(value: boolean) { putFails = value }, newPart() { part = 'new' }, now(value: string) { clock = value },
      onRegister(hook: () => Promise<void>) { registerHook = hook }, onGet(hook: () => Promise<void>) { getHook = hook }, onPut(hook: () => Promise<void>) { putHook = hook },
      error() { return error }, stack() { return stack } }
  } catch (failure) { await close(); throw failure }
}
