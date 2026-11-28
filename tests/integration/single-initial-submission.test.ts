import { createServer } from 'node:http'
import { once } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { site } from '../../src/config/site'
import type { GenerationRow, UploadRow } from '../../src/server/types'
import { createSingleInitialSubmission } from '../../src/server/generations/single-initial-submission'
import { createNanoapiProvider } from '../../src/server/video/nanoapi'
import { createYirProvider } from '../../src/server/video/yir'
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
import { setupInitialSubmission,initialPlan } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'

afterEach(() => vi.restoreAllMocks())
/** 真实双库准入+五stores+本例HTTP；本叶不启动dispatcher或真实第三方。 */
async function fixture(backend: 'd1' | 'postgres', providerId: 'nanoapi' | 'yir') {
  const h = await setupInitialSubmission(backend,false), bodies: string[] = [], polls: string[] = []
  let malformed = false
  const server = createServer(async (request,response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk))
    bodies.push(Buffer.concat(chunks).toString())
    response.writeHead(202,{ Connection: 'close','Content-Type': 'application/json' })
    response.end(malformed ? '{bad' : JSON.stringify(providerId === 'nanoapi' ? { data: { id: 'remote' } } : { id: 'remote' }))
  })
  const close = async () => {
    const closed = server.listening ? new Promise<void>(done => server.close(() => done())) : Promise.resolve()
    server.closeAllConnections(); try { await closed } finally { await h.close() }
  }
  try {
    const marks = h.d1 ? ['?','?','?'] : ['$1','$2','$3']
    await h.database.execute(`UPDATE generations SET provider=${marks[0]},template_id=${marks[1]},duration_id=${marks[2]} WHERE id='generation'`,
      [providerId,site.styles[0].id,site.durations[0].id])
    server.listen(0,'127.0.0.1'); await once(server,'listening')
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing initial transport address')
    const config = { SITE_URL: 'https://website.fixture.invalid',API_URL: 'https://api.fixture.invalid',SESSION_SECRET: 'synthetic-session' }
    const transport: typeof fetch = (input,init) => {
      const expected = providerId === 'nanoapi' ? 'https://api.nanoapi.ai/v1/tasks' : 'https://gateway.yir.ai/v1/videos/generations'
      if (String(input) !== expected) throw new Error('Unregistered initial provider HTTP request')
      return fetch(`http://127.0.0.1:${address.port}/submit`,init)
    }
    const provider = providerId === 'nanoapi' ? createNanoapiProvider({ NANOAPI_API_KEY: 'synthetic' },transport)
      : createYirProvider({ ...config,YIR_API_KEY: 'synthetic' },transport)
    const store = h.d1 ? createD1GenerationSubmissionStore(h.d1) : createPostgresGenerationSubmissionStore(h.pool!)
    const readGeneration = vi.fn((id: string) => h.database.first<GenerationRow>(`SELECT * FROM generations WHERE id=${h.d1 ? '?' : '$1'}`,[id]))
    const deps = { config,provider,providerId,store,readGeneration,
      readUpload: (id: string) => h.database.first<UploadRow>(`SELECT * FROM uploads WHERE id=${h.d1 ? '?' : '$1'}`,[id]),
      start: h.d1 ? createD1GenerationStartStore(h.d1) : createPostgresGenerationStartStore(h.pool!),
      receipt: h.d1 ? createD1SubmissionReceiptStore(h.d1) : createPostgresSubmissionReceiptStore(h.pool!),
      unknown: h.d1 ? createD1SubmissionUnknownStore(h.d1) : createPostgresSubmissionUnknownStore(h.pool!),
      application: h.d1 ? createD1SubmissionApplicationStore(h.d1) : createPostgresSubmissionApplicationStore(h.pool!),
      enqueuePoll: async (id: string) => { polls.push(id) },now: () => '2035-06-01T00:00:00.000Z',newToken: () => 'claim' }
    return { h,deps,store,provider,bodies,polls,close,readGeneration,malformed() { malformed = true },
      run: () => createSingleInitialSubmission(deps)('generation'),
      async snapshot(): Promise<Record<string,Record<string,unknown>[]>> { return { ...await recoveryStoreSnapshot(h),
        generation_submissions: await h.database.query('SELECT * FROM generation_submissions ORDER BY generation_id,stage'),
        generation_scene_files: await h.database.query('SELECT * FROM generation_scene_files ORDER BY generation_id') } } }
  } catch (error) {
    try { await close() } catch (cleanupError) {
      throw new AggregateError([error,cleanupError], 'Single initial fixture setup and cleanup failed', { cause: cleanupError })
    }
    throw error
  }
}
for (const backend of ['d1','postgres'] as const) for (const provider of ['nanoapi','yir'] as const) {
  it(`${backend}/${provider}唯一首提实际HTTP与冻结文本；accepted恢复不读新style不重冻结、不重复POST`,async () => {
    const f = await fixture(backend,provider)
    try {
      expect(await f.run()).toBe('polled'); expect(f.bodies).toHaveLength(1); expect(f.polls).toEqual(['generation'])
      // 检查实际出站HTTP，不能仅证明计划与请求互相一致。
      const payload = JSON.parse(f.bodies[0]!)
      const image = provider === 'nanoapi' ? payload.image_urls[0] : payload.input.references[0].url
      const video = provider === 'nanoapi' ? payload.video_url : payload.input.references[1].url
      expect(new URL(image).origin).toBe('https://api.fixture.invalid')
      expect(new URL(image).pathname).toBe('/media/uploads/upload:owner')
      expect(new URL(video).origin).toBe('https://api.fixture.invalid')
      expect(new URL(video).pathname).toBe(`/media/templates/${site.styles[0].sources[site.durations[0].id]}`)
      const callback = new URL(payload.webhook_url)
      expect(callback.origin).toBe('https://api.fixture.invalid')
      expect(callback.pathname).toBe(`/api/webhooks/${provider}`)
      expect(callback.searchParams.get('gen')).toBe('generation')
      expect(callback.searchParams.get('token')).toBeTruthy()
      const row = await f.store.readInitial('generation')
      expect(row).toMatchObject({ provider,stage: 'single',phase: 'accepted',request_id: 'remote',result_meta: '{}' })
      expect(row!.raw_body).toBe(f.bodies[0]); expect(await f.h.read({ userId: 'owner',generationId: 'generation',orderId: 'missing' }))
        .toMatchObject({ balance: 10,ledger: 10,grants: 10,generation: 'processing' })
      const before = await f.snapshot()
      f.readGeneration.mockRejectedValue(new Error('Current style must not be read during accepted recovery'))
      vi.spyOn(f.provider,'prepareInitial').mockRejectedValue(new Error('Must not re-freeze accepted'))
      expect(await f.run()).toBe('polled'); expect(f.bodies).toHaveLength(1); expect(f.polls).toEqual(['generation','generation'])
      expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it(`${backend}/${provider}prepared恢复只执行持久winner原字节，不读取当前输入重冻结`,async () => {
    const f = await fixture(backend,provider)
    try {
      const frozen = await f.provider.prepareInitial({ generationId: 'generation',style: site.styles[0],durationSeconds: 5,
        imageUrl: 'https://frozen.invalid/image',sourceVideoUrl: 'https://frozen.invalid/video',sourceVideoKey: 'templates/frozen',
        webhookUrl: 'https://frozen.invalid/callback',meta: {} })
      const expectedBody = frozen.rawBody
      await f.store.prepare({ generation_id: 'generation',user_id: 'owner',plan_id: 'frozen',provider,
        stage: 'single',schema_version: 1,endpoint: frozen.endpoint,raw_body: expectedBody,auth_identity: frozen.authIdentity,
        idempotency_key: frozen.idempotencyKey,continuation_body: null,now: '2035-06-01T00:00:00.000Z' })
      f.readGeneration.mockRejectedValue(new Error('Must not read changed input'))
      vi.spyOn(f.provider,'prepareInitial').mockRejectedValue(new Error('Must not re-freeze winner'))
      expect(await f.run()).toBe('polled'); expect(f.bodies).toEqual([expectedBody]); expect(frozen.rawBody).toBe(expectedBody)
    } finally { await f.close() }
  })
  it(`${backend}/${provider}legacy processing无plan先拒绝，不用无效当前style重建或误退款`,async () => {
    const f = await fixture(backend,provider)
    try {
      await f.h.database.execute("UPDATE generations SET status='processing',attempts=1,template_id='removed-style' WHERE id='generation'")
      const before = await f.snapshot()
      expect(await f.run()).toBe('ineligible'); expect(await f.snapshot()).toEqual(before)
      expect(f.bodies).toEqual([]); expect(f.polls).toEqual([])
    } finally { await f.close() }
  })
  it(`${backend}/${provider}原JSON异常markUnknown；新实例unknown/inflight零POST和零再准备`,async () => {
    const f = await fixture(backend,provider)
    try {
      f.malformed(); await expect(f.run()).rejects.toBeInstanceOf(SyntaxError)
      expect(await f.store.readInitial('generation')).toMatchObject({ phase: 'unknown',request_id: null })
      expect(f.bodies).toHaveLength(1); expect(f.polls).toEqual([])
      const before = await f.snapshot()
      vi.spyOn(f.provider,'prepareInitial').mockRejectedValue(new Error('Must not re-freeze unknown'))
      expect(await f.run()).toBe('pending'); expect(await f.snapshot()).toEqual(before); expect(f.bodies).toHaveLength(1)
    } finally { await f.close() }
  })
}

for (const backend of ['d1','postgres'] as const) it(`${backend}/Yir scene持久计划在start/apply之前拒绝，19表零写且无HTTP`,async () => {
  const f = await fixture(backend,'yir')
  try {
    await f.store.prepare(initialPlan(true))
    const before = await f.snapshot()
    expect(await f.run()).toBe('ineligible'); expect(await f.snapshot()).toEqual(before)
    expect(f.bodies).toEqual([]); expect(f.polls).toEqual([])
  } finally { await f.close() }
})
