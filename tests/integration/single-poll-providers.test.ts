import { createServer } from 'node:http'
import { once } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { site } from '../../src/config/site'
import { runInitialSubmission } from '../../src/server/generations/initial-submission-service'
import { pollSingleGeneration, type SinglePollDependencies } from '../../src/server/generations/single-poll'
import { createNanoapiProvider } from '../../src/server/video/nanoapi'
import { createYirProvider } from '../../src/server/video/yir'
import { createD1GenerationPollStore } from '../../src/server/platform/database/d1-generation-poll-store'
import { createPostgresGenerationPollStore } from '../../src/server/platform/database/postgres-generation-poll-store'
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
import { createD1GenerationCompletionStore, createPostgresGenerationCompletionStore } from '../../src/server/platform/database/generation-completion-store'
import { createD1GenerationFailureStore } from '../../src/server/platform/database/d1-generation-failure-store'
import { createPostgresGenerationFailureStore } from '../../src/server/platform/database/postgres-generation-failure-store'
import { createD1NotificationQueryStore, createPostgresNotificationQueryStore } from '../../src/server/platform/database/notification-query-store'
import { createD1EmailOutboxStore, createPostgresEmailOutboxStore } from '../../src/server/platform/database/email-outbox-store'
import { setupInitialSubmission } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })
/** 两库真准入/五store冻结首提及真实供应商HTTP；对象和运输明确受控，不冒SDK装配。 */
async function fixture(backend: 'd1' | 'postgres', providerId: 'nanoapi' | 'yir') {
  const h = await setupInitialSubmission(backend,false), requests: string[] = [], objects = new Map<string,Uint8Array>()
  let completed = false, missingOutput = false
  const server = createServer((request,response) => {
    requests.push(`${request.method} ${request.url}`); request.resume()
    response.setHeader('Connection','close'); response.setHeader('content-type','application/json')
    if (request.url === '/output') { response.setHeader('content-length','5'); response.end('movie'); return }
    const job = { id: 'remote', status: completed ? 'succeeded' : 'running', outputs: missingOutput ? [] : [{ url: 'https://fixture.invalid/output' }],
      result: missingOutput ? undefined : { availability: 'available', files: [{ url: 'https://fixture.invalid/output', media_type: 'video/mp4' }] },
      billing: providerId === 'yir' ? { status: 'settled', total_charged_by_yir: '0.12' } : { charged: '0.12' } }
    response.end(JSON.stringify(providerId === 'nanoapi' ? { data: job } : job))
  })
  async function close() {
    const closed = server.listening ? new Promise<void>(resolve => server.close(() => resolve())) : Promise.resolve()
    server.closeAllConnections(); try { await closed } finally { await h.close() }
  }
  try {
    // 明确首提之前的provider历史选择；积分仍来自真实创建事务，未伪造accepted行。
    await h.database.execute(`UPDATE generations SET provider=${h.d1 ? '?' : '$1'} WHERE id='generation'`,[providerId])
    server.listen(0,'127.0.0.1'); await once(server,'listening')
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing provider transport')
    const actual = globalThis.fetch, allowed = new Set(['https://api.nanoapi.ai/v1/tasks','https://api.nanoapi.ai/v1/tasks/remote',
      'https://gateway.yir.ai/v1/videos/generations','https://gateway.yir.ai/v1/jobs/remote/status?wait=0',
      'https://gateway.yir.ai/v1/jobs/remote','https://fixture.invalid/output'])
    const transport: typeof fetch = (input,init) => {
      const url = input instanceof Request ? input.url : String(input)
      if (!allowed.has(url)) throw new Error('Unregistered single provider HTTP request')
      const parsed = new URL(url)
      return actual(`http://127.0.0.1:${address.port}${parsed.pathname}${parsed.search}`,init)
    }
    // 旧status内部仍使用global fetch；只在此测试进程桥接精确合成上游，禁止任意外网。
    vi.stubGlobal('fetch',transport)
    const provider = providerId === 'nanoapi' ? createNanoapiProvider({ NANOAPI_API_KEY: 'synthetic' },transport)
      : createYirProvider({ SITE_URL: 'https://fixture.invalid', SESSION_SECRET: 'synthetic', YIR_API_KEY: 'synthetic' },transport)
    const store = h.d1 ? createD1GenerationSubmissionStore(h.d1) : createPostgresGenerationSubmissionStore(h.pool!)
    const frozen = await provider.prepareInitial({ generationId: 'generation', style: { ...site.styles[0], scene: null },
      durationSeconds: 5, imageUrl: 'https://fixture.invalid/image', sourceVideoUrl: 'https://fixture.invalid/template',
      sourceVideoKey: 'templates/source.mp4', webhookUrl: 'https://fixture.invalid/callback', meta: {} })
    const frozenBody = frozen.rawBody
    expect(frozen.stage).toBe('single'); expect(frozen.continuationBody).toBeNull()
    await runInitialSubmission({ store,
      start: h.d1 ? createD1GenerationStartStore(h.d1) : createPostgresGenerationStartStore(h.pool!),
      receipt: h.d1 ? createD1SubmissionReceiptStore(h.d1) : createPostgresSubmissionReceiptStore(h.pool!),
      unknown: h.d1 ? createD1SubmissionUnknownStore(h.d1) : createPostgresSubmissionUnknownStore(h.pool!),
      application: h.d1 ? createD1SubmissionApplicationStore(h.d1) : createPostgresSubmissionApplicationStore(h.pool!),
      prepareCurrent: async () => ({ generation_id: 'generation', user_id: 'owner', plan_id: 'initial:generation', provider: providerId,
        stage: frozen.stage, schema_version: frozen.schemaVersion, endpoint: frozen.endpoint, raw_body: frozenBody,
        auth_identity: frozen.authIdentity, idempotency_key: frozen.idempotencyKey, continuation_body: null, now: '2035-06-01T00:00:00.000Z' }),
      execute: async row => {
        expect(row.raw_body).toBe(frozenBody)
        const result = await provider.executeInitial(frozen)
        return { requestId: result.requestId, resultMeta: JSON.stringify(result.meta) }
      }, enqueuePoll: async () => {}, now: () => '2035-06-01T00:00:00.000Z', newToken: () => 'claim',
    },'generation')
    expect(requests.filter(r => r.startsWith('POST'))).toHaveLength(1)
    const polls: string[] = [], deleted: string[] = []
    const deps: SinglePollDependencies = { providerId, provider, submission: store,
      poll: h.d1 ? createD1GenerationPollStore(h.d1) : createPostgresGenerationPollStore(h.pool!),
      completion: h.d1 ? createD1GenerationCompletionStore(h.d1) : createPostgresGenerationCompletionStore(h.pool!),
      failure: h.d1 ? createD1GenerationFailureStore(h.d1) : createPostgresGenerationFailureStore(h.pool!),
      writer: { async putStream(key,body) { objects.set(key,new Uint8Array(await new Response(body).arrayBuffer())) },
        async putBytes(key,body) { objects.set(key,body) } },
      objects: { async delete(key) { deleted.push(key); objects.delete(key) } },
      queue: { async enqueue(message,delay) { expect(delay).toBe(providerId === 'nanoapi' ? 30 : 20); polls.push(message.generationId) } },
      notifications: { query: h.d1 ? createD1NotificationQueryStore(h.d1) : createPostgresNotificationQueryStore(h.pool!),
        email: { store: h.d1 ? createD1EmailOutboxStore(h.d1) : createPostgresEmailOutboxStore(h.pool!), config: () => null },
        adminEmails: () => [], chat: async () => {} }, outputTransport: transport, now: () => '2035-06-01T00:01:00.000Z' }
    return { h, deps, objects, polls, deleted, requests, close, complete() { completed = true }, completeWithoutOutput() { completed = true; missingOutput = true },
      async snapshot(): Promise<Record<string,Record<string,unknown>[]>> { return { ...await recoveryStoreSnapshot(h),
        generation_submissions: await h.database.query('SELECT * FROM generation_submissions ORDER BY generation_id,stage'),
        generation_scene_files: await h.database.query('SELECT * FROM generation_scene_files ORDER BY generation_id') } },
      run: () => pollSingleGeneration(deps,'generation') }
  } catch (error) {
    try { await close() } catch (cleanupError) {
      throw new AggregateError([error,cleanupError], 'Single provider fixture setup and cleanup failed', { cause: cleanupError })
    }
    throw error
  }
}
for (const backend of ['d1','postgres'] as const) for (const provider of ['nanoapi','yir'] as const) {
  it(`${backend}/${provider}真实single冻结POST后pending续排、完成GET下载入账成本通知，重放零再POST/删除`, async () => {
    const f = await fixture(backend,provider)
    try {
      expect(await f.run()).toBe('pending'); expect(f.polls).toEqual(['generation'])
      f.complete(); expect(await f.run()).toBe('succeeded')
      expect(f.objects.get('outputs/owner/generation.mp4')).toEqual(new TextEncoder().encode('movie'))
      expect(await f.h.database.first("SELECT provider_cost_cents,status FROM generations WHERE id='generation'"))
        .toEqual({ provider_cost_cents: 12, status: 'succeeded' })
      expect(await f.h.read({ userId: 'owner', orderId: 'missing', generationId: 'generation' }))
        .toMatchObject({ balance: 10, ledger: 10, grants: 10 })
      expect(await f.h.database.query('SELECT dedupe_key,template FROM email_outbox'))
        .toEqual([{ dedupe_key: 'generation_succeeded:generation', template: 'generation_succeeded' }])
      const before = await f.snapshot(), count = f.requests.length
      expect(Object.keys(before)).toHaveLength(19)
      expect(await f.run()).toBe('ineligible'); expect(await f.snapshot()).toEqual(before)
      expect(f.requests).toHaveLength(count); expect(f.deleted).toEqual([])
      expect(f.requests.filter(r => r.startsWith('POST'))).toHaveLength(1)
    } finally { await f.close() }
  })
}

for (const backend of ['d1','postgres'] as const) it(`${backend}/Yir single损坏scene metadata在status前拒绝，真实19表零写且无新HTTP`,async () => {
  const f = await fixture(backend,'yir')
  try {
    const mark = f.h.d1 ? '?' : '$1', meta = '{"stage":"scene"}'
    // 显式损坏已接受metadata与当前指针，避免先被普通等值门拦住。
    await f.h.database.execute(`UPDATE generation_submissions SET result_meta=${mark} WHERE generation_id='generation'`,[meta])
    await f.h.database.execute(`UPDATE generations SET provider_meta=${mark} WHERE id='generation'`,[meta])
    const before = await f.snapshot(), count = f.requests.length
    expect(Object.keys(before)).toHaveLength(19)
    await expect(f.run()).rejects.toThrow('Yir single metadata cannot contain another stage')
    expect(await f.snapshot()).toEqual(before); expect(f.requests).toHaveLength(count)
    expect(f.objects.size).toBe(0); expect(f.polls).toEqual([]); expect(f.deleted).toEqual([])
  } finally { await f.close() }
})

/** 缺失成功输出不得调用失败存储；两库真实快照证明不退款、不改终态、不追加付费请求。 */
for (const backend of ['d1', 'postgres'] as const) for (const provider of ['nanoapi', 'yir'] as const) {
  it(`${backend}/${provider}成功响应缺失输出保留处理状态且不退款`, async () => {
    const f = await fixture(backend, provider)
    try {
      f.completeWithoutOutput()
      const failure = vi.spyOn(f.deps.failure, 'fail'), before = await f.snapshot()
      await expect(f.run()).rejects.toThrow(provider === 'nanoapi' ? 'Invalid NanoAPI output' : 'Invalid Yir video output')
      expect(failure).not.toHaveBeenCalled()
      expect(await f.snapshot()).toEqual(before)
      expect(f.objects.size).toBe(0)
      expect(f.polls).toEqual([])
      expect(f.requests.filter(request => request.startsWith('POST'))).toHaveLength(1)
    } finally { await f.close() }
  })
}
