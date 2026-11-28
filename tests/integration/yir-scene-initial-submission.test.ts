import { createServer } from 'node:http'
import { once } from 'node:events'
import { expect, it } from 'vitest'
import { site } from '../../src/config/site'
import { createYirSceneInitialSubmission } from '../../src/server/generations/yir-scene-initial-submission'
import { createD1GenerationSubmissionStore } from '../../src/server/platform/database/d1-generation-submission-store'
import { createPostgresGenerationSubmissionStore } from '../../src/server/platform/database/postgres-generation-submission-store'
import { createD1GenerationStartStore } from '../../src/server/platform/database/d1-generation-start-store'
import { createPostgresGenerationStartStore } from '../../src/server/platform/database/postgres-generation-start-store'
import { createD1SubmissionReceiptStore } from '../../src/server/platform/database/d1-submission-receipt-store'
import { createPostgresSubmissionReceiptStore } from '../../src/server/platform/database/postgres-submission-receipt-store'
import { createD1SubmissionUnknownStore } from '../../src/server/platform/database/d1-submission-unknown-store'
import { createPostgresSubmissionUnknownStore } from '../../src/server/platform/database/postgres-submission-unknown-store'
import { createD1SubmissionApplicationStore } from '../../src/server/platform/database/d1-submission-application-store'
import { createPostgresSubmissionApplicationStore } from '../../src/server/platform/database/postgres-submission-application-store'
import type { GenerationRow, UploadRow } from '../../src/server/types'
import { setupInitialSubmission } from './submission-initial-contract'

/** 使用真实创建与双库原生stores，只将明确gateway端点转到本例HTTP。 */
async function fixture(backend: 'd1' | 'postgres') {
  const h = await setupInitialSubmission(backend, true), style = site.styles[0], originalScene = style.scene
  const posts: string[] = [], queued: string[] = []
  let drop = false
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk))
      posts.push(Buffer.concat(chunks).toString()); response.setHeader('Connection', 'close')
      if (request.method !== 'POST' || request.url !== '/v1/images/generations') throw new Error('Unexpected scene endpoint')
      if (drop) { request.socket.destroy(); return }
      response.end('{"id":"scene-remote"}')
    })().catch(error => response.destroy(error))
  })
  async function close() {
    Object.assign(style, { scene: originalScene })
    const done = server.listening ? new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) : Promise.resolve()
    server.closeAllConnections(); try { await done } finally { await h.close() }
  }
  try {
    Object.assign(style, { scene: { frame: 'scene.png', prompt: 'Frozen scene prompt' } })
    const mark = (index: number) => h.d1 ? '?' : `$${index}`
    await h.database.execute(`UPDATE generations SET template_id=${mark(1)},duration_id=${mark(2)} WHERE id='generation'`, [style.id, site.durations[0].id])
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing scene HTTP port')
    const transport: typeof fetch = (input, init) => {
      if (String(input) !== 'https://gateway.yir.ai/v1/images/generations') throw new Error('Blocked scene destination')
      return fetch(`http://127.0.0.1:${address.port}/v1/images/generations`, init)
    }
    const store = h.d1 ? createD1GenerationSubmissionStore(h.d1) : createPostgresGenerationSubmissionStore(h.pool!)
    const run = createYirSceneInitialSubmission({ config: { SITE_URL: 'https://scene.synthetic', SESSION_SECRET: 'synthetic-session' },
      yirKey: 'synthetic-yir', transport, store,
      readGeneration: id => h.database.first<GenerationRow>(`SELECT * FROM generations WHERE id=${mark(1)}`, [id]),
      readUpload: id => h.database.first<UploadRow>(`SELECT * FROM uploads WHERE id=${mark(1)}`, [id]),
      start: h.d1 ? createD1GenerationStartStore(h.d1) : createPostgresGenerationStartStore(h.pool!),
      receipt: h.d1 ? createD1SubmissionReceiptStore(h.d1) : createPostgresSubmissionReceiptStore(h.pool!),
      unknown: h.d1 ? createD1SubmissionUnknownStore(h.d1) : createPostgresSubmissionUnknownStore(h.pool!),
      application: h.d1 ? createD1SubmissionApplicationStore(h.d1) : createPostgresSubmissionApplicationStore(h.pool!),
      now: () => '2035-06-01T00:00:04.000Z', newToken: () => crypto.randomUUID(),
      async enqueuePoll(id) { queued.push(id) } })
    return { h, store, posts, queued, close, run: () => run('generation'),
      drop() { drop = true }, removeScene() { Object.assign(style, { scene: null }) } }
  } catch (error) { await close(); throw error }
}
for (const backend of ['d1', 'postgres'] as const) {
  it(`${backend}场景首提冻结并只POST一次，配置改变后仅恢复原scene收据`, async () => {
    const f = await fixture(backend)
    try {
      expect(await f.run()).toBe('polled')
      const row = await f.store.readInitial('generation')
      expect(row).toMatchObject({ stage: 'scene', provider: 'yir', phase: 'accepted', request_id: 'scene-remote' })
      expect(row?.raw_body).toBe(f.posts[0]); expect(row?.continuation_body).toContain('"stage":"scene"')
      f.removeScene(); expect(await f.run()).toBe('polled'); expect(f.posts).toHaveLength(1)
      expect(await f.store.readInitial('generation')).toEqual(row); expect(f.queued).toEqual(['generation', 'generation'])
    } finally { await f.close() }
  })
  it(`${backend}场景结果未知不重发，且不读取当前已移除scene配置`, async () => {
    const f = await fixture(backend)
    try {
      f.drop(); await expect(f.run()).rejects.toBeInstanceOf(Error)
      expect(await f.store.readInitial('generation')).toMatchObject({ phase: 'unknown', stage: 'scene', request_id: null })
      f.removeScene(); expect(await f.run()).toBe('pending'); expect(f.posts).toHaveLength(1); expect(f.queued).toEqual([])
    } finally { await f.close() }
  })
  it(`${backend}真实并发首提仅唯一start赢家POST`, async () => {
    const f = await fixture(backend)
    try {
      const results = await Promise.all([f.run(), f.run()])
      expect(results).toContain('polled'); expect(f.posts).toHaveLength(1)
      expect(await f.store.readInitial('generation')).toMatchObject({ stage: 'scene', phase: 'accepted', request_id: 'scene-remote' })
    } finally { await f.close() }
  })
}
