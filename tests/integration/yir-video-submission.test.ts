import { createServer } from 'node:http'
import { once } from 'node:events'
import type { Socket } from 'node:net'
import { describe, expect, it } from 'vitest'
import { createYirProvider } from '../../src/server/video/yir'
import { runVideoSubmission, type VideoSubmissionDependencies } from '../../src/server/generations/video-submission-service'
import { createD1VideoSubmissionReceiptStore } from '../../src/server/platform/database/d1-submission-receipt-store'
import { createPostgresVideoSubmissionReceiptStore } from '../../src/server/platform/database/postgres-submission-receipt-store'
import { createD1VideoSubmissionUnknownStore } from '../../src/server/platform/database/d1-submission-unknown-store'
import { createPostgresVideoSubmissionUnknownStore } from '../../src/server/platform/database/postgres-submission-unknown-store'
import { createD1VideoSubmissionApplicationStore } from '../../src/server/platform/database/d1-video-submission-application-store'
import { createPostgresVideoSubmissionApplicationStore } from '../../src/server/platform/database/postgres-video-submission-application-store'
import { createD1AccountDeletionStore } from '../../src/server/platform/database/d1-account-deletion-store'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { videoFixture, videoStartNow } from './video-submission-fixture'

/** 真实scene/Files/video prepare和native stores；仅供应商网络映射本例独占随机端口。 */
async function fixture(backend: 'd1' | 'postgres') {
  const f = await videoFixture(backend), sockets = new Set<Socket>(), posts: { body: string; key: string | string[] | undefined; auth: string | undefined }[] = []
  let executionError: unknown, executionStack: string | undefined
  let gets = 0, reply = '{"id":"video-remote"}', status = 200, drop = false, queued = 0
  let hook: (() => Promise<void>) | undefined, getHook: (() => Promise<void>) | undefined, queueError: Error | undefined, networkError: unknown, networkStack: string | undefined
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk))
      response.setHeader('Connection', 'close')
      if (request.method === 'GET' && request.url === '/v1/files/file') {
        gets++; await getHook?.(); response.end(JSON.stringify({ id: 'file', object: 'file', status: 'ready', name: 'scene-generation.png',
          media_type: 'image/png', size: 7, expires_at: f.expiry })); return
      }
      if (request.method !== 'POST' || request.url !== '/v1/videos/generations') { response.statusCode = 404; response.end('{}'); return }
      posts.push({ body: Buffer.concat(chunks).toString(), key: request.headers['idempotency-key'], auth: request.headers.authorization })
      await hook?.()
      if (drop) { request.socket.destroy(); return }
      response.statusCode = status; response.end(reply)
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
    const transport: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.origin !== 'https://gateway.yir.ai' || !['/v1/files/file','/v1/videos/generations'].includes(url.pathname)
        || url.search || url.hash) throw new Error('Blocked non-harness request')
      const target = new URL(url.pathname, origin); if (target.origin !== origin) throw new Error('Blocked non-harness origin')
      try { return await fetch(target, init) }
      catch (error) { networkError = error; networkStack = error instanceof Error ? error.stack : undefined; throw error }
    }
    const provider = createYirProvider({ SITE_URL: 'https://frozen.example', YIR_API_KEY: 'synthetic-yir' }, transport)
    const deps: VideoSubmissionDependencies = { store: f.store, files: f.deps.store,
      provider: { files: provider.files, async executePreparedVideo(plan) {
        try { return await provider.executePreparedVideo(plan) }
        catch (error) { executionError = error; executionStack = error instanceof Error ? error.stack : undefined; throw error }
      } },
      receipt: f.h.d1 ? createD1VideoSubmissionReceiptStore(f.h.d1) : createPostgresVideoSubmissionReceiptStore(f.h.pool!),
      unknown: f.h.d1 ? createD1VideoSubmissionUnknownStore(f.h.d1) : createPostgresVideoSubmissionUnknownStore(f.h.pool!),
      application: f.h.d1 ? createD1VideoSubmissionApplicationStore(f.h.d1) : createPostgresVideoSubmissionApplicationStore(f.h.pool!),
      now: () => videoStartNow, newToken: () => 'execute-token', async enqueuePoll() { if (queueError) throw queueError; queued++ } }
    return { ...f, close, deps, failure: f.deps.failure, provider, posts, gets: () => gets, queued: () => queued, run: () => runVideoSubmission(deps, 'generation'),
      response(body: string, code = 200) { reply = body; status = code }, drop() { drop = true }, onPost(value: () => Promise<void>) { hook = value }, onGet(value: () => Promise<void>) { getHook = value },
      queueFault(error?: Error) { queueError = error }, networkError: () => networkError, networkStack: () => networkStack, executionError: () => executionError, executionStack: () => executionStack }
  } catch (error) { await close(); throw error }
}
for (const backend of ['d1','postgres'] as const) describe(`${backend} Yir video持久执行`, () => {
  it('并发只有唯一start赢家按冻结字节POST；accepted重复仅续排，三账不变', async () => {
    const f = await fixture(backend)
    try {
      const before = await f.snapshot(), plan = await f.store.readVideo('generation')
      const result = await Promise.all([f.run(), f.run()]); expect(result).toContain('polled')
      expect(f.posts).toEqual([{ body: plan!.raw_body, key: 'generation', auth: 'Bearer synthetic-yir' }])
      expect(await f.store.readVideo('generation')).toMatchObject({ phase: 'accepted', request_id: 'video-remote', result_meta: '{"stage":"video","sceneCostCents":7}' })
      const after = await f.snapshot()
      const meta = '{"stage":"video","sceneCostCents":7}'
      expect(after).toEqual({ ...before, generations: before.generations.map(row => row.id === 'generation' ? { ...row,
        provider_request_id: 'video-remote', provider_meta: meta, started_at: videoStartNow, updated_at: videoStartNow } : row),
        generation_submissions: before.generation_submissions.map(row => row.stage === 'video' ? { ...row, phase: 'accepted',
          claim_token: 'execute-token', request_id: 'video-remote', result_meta: meta, accepted_at: videoStartNow, updated_at: videoStartNow } : row) })
      expect(after.generations[0]).toMatchObject({ status: 'processing', attempts: 1, provider_request_id: 'video-remote', provider_meta: '{"stage":"video","sceneCostCents":7}' })
      const gets = f.gets(); expect(await f.run()).toBe('polled'); expect(f.gets()).toBe(gets); expect(f.posts).toHaveLength(1)
      expect(await f.snapshot()).toEqual(after); expect(f.queued()).toBeGreaterThanOrEqual(2)
    } finally { await f.close() }
  })
  it('网络/JSON/缺ID/HTTP协议失败持久unknown；原网络对象stack不变且重投零HTTP', async () => {
    for (const fault of ['network','json','id','http'] as const) {
      const f = await fixture(backend)
      try {
        if (fault === 'network') f.drop()
        if (fault === 'json') f.response('{broken')
        if (fault === 'id') f.response('{}')
        if (fault === 'http') f.response('{"error":{"message":"not logged"}}', 503)
        const error: unknown = await f.run().catch(value => value)
        expect(error).toBeInstanceOf(Error); expect(error).toBe(f.executionError())
        expect(error instanceof Error ? error.stack : undefined).toBe(f.executionStack())
        if (fault === 'network') { expect(error).toBe(f.networkError()); expect(error instanceof Error ? error.stack : undefined).toBe(f.networkStack()) }
        if (fault === 'json') expect(error).toBeInstanceOf(SyntaxError)
        expect(await f.store.readVideo('generation')).toMatchObject({ phase: 'unknown', claim_token: 'execute-token', request_id: null })
        const before = await f.snapshot(), gets = f.gets()
        expect(await f.run()).toBe('pending'); expect(f.posts).toHaveLength(1); expect(f.gets()).toBe(gets); expect(await f.snapshot()).toEqual(before)
      } finally { await f.close() }
    }
  })
  it('inflight历史不读Files不POST；轮换prepared凭据明确诊断，accepted不依赖新凭据', async () => {
    const f = await fixture(backend)
    try {
      f.deps.provider = createYirProvider({ SITE_URL: 'https://unused.example', YIR_API_KEY: 'rotated' }, async () => { throw new Error('Rotated credential must not access network') })
      await expect(f.run()).rejects.toThrow('credential identity changed'); expect(f.gets()).toBe(0); expect(f.posts).toHaveLength(0)
      expect((await f.store.startPrepared(f.command)).kind).toBe('started')
      expect(await f.run()).toBe('pending'); expect(f.gets()).toBe(0)
      await f.deps.receipt.recordReceipt({ generationId: 'generation', stage: 'video', planId: 'video-plan', claimToken: 'video-token',
        requestId: 'already-paid', resultMeta: '{"stage":"video","sceneCostCents":7}', now: videoStartNow })
      expect(await f.run()).toBe('polled'); expect(f.gets()).toBe(0); expect(f.posts).toHaveLength(0)
    } finally { await f.close() }
  })
  it('排poll原错不回queued；后续accepted恢复不POST且保已写live和三账', async () => {
    const f = await fixture(backend), error = new Error('queue unavailable'), stack = error.stack
    try {
      f.queueFault(error); const caught: unknown = await f.run().catch(value => value)
      expect(caught).toBe(error); expect(error.stack).toBe(stack)
      expect(await f.store.readVideo('generation')).toMatchObject({ phase: 'accepted', request_id: 'video-remote' })
      const before = await f.snapshot(); expect(before.generations[0]).toMatchObject({ status: 'processing', provider_request_id: 'video-remote' })
      f.queueFault(); expect(await f.run()).toBe('polled'); expect(f.posts).toHaveLength(1); expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it('远端响应前实际注销：晚到ID仅保退休事实，不复活或排poll', async () => {
    const f = await fixture(backend)
    try {
      const original = await f.snapshot()
      const deletion = f.h.d1 ? createD1AccountDeletionStore(f.h.d1) : createPostgresAccountDeletionStore(f.h.pool!)
      f.onPost(async () => { await deletion.commit({ expected: await deletion.preflight('owner'), emailHash: 'fixture-owner-hash', now: '2035-06-01T00:00:06.000Z' }) })
      expect(await f.run()).toBe('ineligible')
      expect(await f.store.readVideo('generation')).toMatchObject({ phase: 'accepted', request_id: 'video-remote',
        raw_body: null, endpoint: null, result_meta: null })
      const before = await f.snapshot()
      expect(before.generations).toEqual(original.generations.filter(row => row.user_id !== 'owner'))
      expect(before.users.filter(row => row.id !== 'owner')).toEqual(original.users.filter(row => row.id !== 'owner'))
      expect(before.users.find(row => row.id === 'owner')).toMatchObject({ status: 'deleted',credits: 0,email: 'deleted+owner@deleted.invalid' })
      expect(f.queued()).toBe(0)
      expect(await f.run()).toBe('ineligible'); expect(f.posts).toHaveLength(1); expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it('合法端点/键/成本边界严格拒绝，执行首await前固定原字节且不重选配置', async () => {
    const f = await fixture(backend)
    try {
      const plan = await f.store.readVideo('generation')
      if (!plan?.raw_body || !plan.endpoint || !plan.idempotency_key || plan.scene_cost_cents === null) throw new Error('Missing prepared fixture')
      const input = { provider: 'yir' as const, stage: 'video' as const, schemaVersion: 1 as const, generationId: 'generation',
        endpoint: plan.endpoint, rawBody: ' { "model": "original", "input": {}, "parameters": {} }\n',
        authIdentity: plan.auth_identity, idempotencyKey: plan.idempotency_key, sceneCostCents: plan.scene_cost_cents }
      const expectedBody = input.rawBody, original = { ...input }
      // 仅供应商协议层测试：不冒称这次直接调用具备native start授权。
      const pending = f.provider.executePreparedVideo(input); input.rawBody = '{}'; input.idempotencyKey = 'changed'
      expect(await pending).toEqual({ requestId: 'video-remote', meta: { stage: 'video', sceneCostCents: 7 } })
      expect(f.posts[0]).toEqual({ body: expectedBody, key: 'generation', auth: 'Bearer synthetic-yir' })
      for (const patch of [{ endpoint: 'https://other.example/paid' }, { idempotencyKey: 'wrong' },
        { sceneCostCents: -1 }, { sceneCostCents: 2147483648 }, { sceneCostCents: 0.5 }])
        await expect(f.provider.executePreparedVideo({ ...original, ...patch })).rejects.toThrow('Invalid frozen Yir video plan')
      expect(f.posts).toHaveLength(1)
    } finally { await f.close() }
  })
  it('真实GET期间注销使native start失权；不借旧read外发video或修改注销结果', async () => {
    const f = await fixture(backend)
    let retired: Record<string, Record<string, unknown>[]> | undefined
    try {
      const deletion = f.h.d1 ? createD1AccountDeletionStore(f.h.d1) : createPostgresAccountDeletionStore(f.h.pool!)
      f.onGet(async () => {
        await deletion.commit({ expected: await deletion.preflight('owner'), emailHash: 'fixture-owner-hash', now: videoStartNow })
        retired = await f.snapshot()
      })
      expect(await f.run()).toBe('ineligible'); expect(retired).toBeDefined(); expect(await f.snapshot()).toEqual(retired)
      expect(f.posts).toHaveLength(0); expect(f.queued()).toBe(0)
    } finally { await f.close() }
  })
  it('unknown实际尾约束也失败时仍重抛原JSON异常；inflight重投不发HTTP', async () => {
    const f = await fixture(backend)
    try {
      if (backend === 'd1') await f.h.database.execute("CREATE TRIGGER video_unknown_fault AFTER UPDATE OF phase ON generation_submissions WHEN NEW.phase='unknown' BEGIN SELECT RAISE(ABORT,'video unknown tail'); END")
      else {
        await f.h.database.execute("CREATE FUNCTION video_unknown_fault_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.phase='unknown' THEN RAISE EXCEPTION 'video unknown tail'; END IF; RETURN NEW; END $$")
        await f.h.database.execute("CREATE TRIGGER video_unknown_fault AFTER UPDATE ON generation_submissions FOR EACH ROW EXECUTE FUNCTION video_unknown_fault_fn()")
      }
      f.response('{broken'); const error: unknown = await f.run().catch(value => value)
      expect(error).toBeInstanceOf(SyntaxError); expect(error).toBe(f.executionError())
      expect(error instanceof Error ? error.stack : undefined).toBe(f.executionStack())
      expect(await f.store.readVideo('generation')).toMatchObject({ phase: 'inflight', request_id: null })
      const before = await f.snapshot(); expect(await f.run()).toBe('pending'); expect(f.posts).toHaveLength(1); expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it('真实receipt尾约束故障保inflight和原driver Error；后续不重复付费', async () => {
    const f = await fixture(backend)
    let driverError: unknown, stack: string | undefined
    try {
      const original = f.deps.receipt.recordReceipt.bind(f.deps.receipt)
      f.deps.receipt = { async recordReceipt(command) {
        try { return await original(command) } catch (error) { driverError = error; stack = error instanceof Error ? error.stack : undefined; throw error }
      } }
      if (backend === 'd1') await f.h.database.execute("CREATE TRIGGER video_receipt_fault AFTER UPDATE OF phase ON generation_submissions WHEN NEW.phase='accepted' BEGIN SELECT RAISE(ABORT,'video receipt tail'); END")
      else {
        await f.h.database.execute("CREATE FUNCTION video_receipt_fault_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.phase='accepted' THEN RAISE EXCEPTION 'video receipt tail'; END IF; RETURN NEW; END $$")
        await f.h.database.execute("CREATE TRIGGER video_receipt_fault AFTER UPDATE ON generation_submissions FOR EACH ROW EXECUTE FUNCTION video_receipt_fault_fn()")
      }
      const caught: unknown = await f.run().catch(value => value)
      expect(caught).toBeInstanceOf(Error); expect(caught).toBe(driverError); expect(stack).toBeTruthy()
      expect(caught instanceof Error ? caught.stack : undefined).toBe(stack)
      expect(await f.store.readVideo('generation')).toMatchObject({ phase: 'inflight', request_id: null })
      const before = await f.snapshot(); expect(await f.run()).toBe('pending'); expect(await f.snapshot()).toEqual(before); expect(f.posts).toHaveLength(1)
    } finally { await f.close() }
  })
})
