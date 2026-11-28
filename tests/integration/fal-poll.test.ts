import { createServer } from 'node:http'
import { once } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import type { UploadRow } from '../../src/server/types'
import { site } from '../../src/config/site'
import type { SinglePollDependencies } from '../../src/server/generations/single-poll'
import { pollSingleGeneration } from '../../src/server/generations/single-poll'
import { createSingleInitialSubmission } from '../../src/server/generations/single-initial-submission'
import { createFalProvider } from '../../src/server/video/fal'
import * as notifications from '../../src/server/notifications'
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

afterEach(() => vi.restoreAllMocks())
/** 真实双库、Fal状态/结果/下载HTTP与完整通知，外部队列及对象为受控能力。 */
async function fixture(backend: 'd1' | 'postgres') {
  const h = await setupInitialSubmission(backend, false)
  const requests: string[] = [], polls: string[] = [], deleted: string[] = [], objects = new Map<string, Uint8Array>()
  let mode = 'pending', clock = '2035-06-01T00:01:00.000Z', statusHook: (() => Promise<void>) | undefined
  let putHook: (() => Promise<void>) | undefined, failure: Error | undefined
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`)
    response.setHeader('Connection', 'close')
    if (request.method === 'POST') { request.resume(); return response.end(JSON.stringify({ request_id: 'remote', status_url: 'https://fixture.invalid/status', response_url: 'https://fixture.invalid/result' })) }
    if (request.url === '/status') {
      if (mode === 'unauthorized') { response.statusCode = 401; return response.end('{}') }
      return response.end(mode === 'malformed' ? '{bad' : JSON.stringify({ status: mode === 'pending' ? 'IN_QUEUE' : 'COMPLETED', ...(mode === 'failed' ? { error: 'failed' } : {}) }))
    }
    if (request.url === '/result') return response.end(JSON.stringify({ video: { url: 'https://fixture.invalid/output' } }))
    if (request.url === '/output') { response.setHeader('Content-Length', '5'); return response.end('movie') }
    response.statusCode = 404; response.end()
  })
  const sockets = new Set<import('node:net').Socket>()
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  async function close() {
    const done = server.listening ? new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) : Promise.resolve()
    for (const socket of sockets) socket.destroy()
    try { await done } finally { await h.close() }
  }
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing synthetic HTTP port')
    const transport: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      if (url.pathname === '/status' && failure) throw failure
      const response = await fetch(`http://127.0.0.1:${address.port}${url.pathname}${url.search}`, init)
      if (url.pathname === '/status') await statusHook?.()
      return response
    }
    const poll = h.d1 ? createD1GenerationPollStore(h.d1) : createPostgresGenerationPollStore(h.pool!)
    const submission = h.d1 ? createD1GenerationSubmissionStore(h.d1) : createPostgresGenerationSubmissionStore(h.pool!)
    const storeDeps = { store: submission,
      start: h.d1 ? createD1GenerationStartStore(h.d1) : createPostgresGenerationStartStore(h.pool!),
      receipt: h.d1 ? createD1SubmissionReceiptStore(h.d1) : createPostgresSubmissionReceiptStore(h.pool!),
      unknown: h.d1 ? createD1SubmissionUnknownStore(h.d1) : createPostgresSubmissionUnknownStore(h.pool!),
      application: h.d1 ? createD1SubmissionApplicationStore(h.d1) : createPostgresSubmissionApplicationStore(h.pool!) }
    const config = { SITE_URL: 'https://fixture.invalid', SESSION_SECRET: 'fixture-signing-key' }
    await h.database.execute(`UPDATE generations SET template_id=${h.d1 ? '?' : '$1'},duration_id=${h.d1 ? '?' : '$2'} WHERE id='generation'`, [site.styles[0].id, site.durations[0].id])
    await createSingleInitialSubmission({ ...storeDeps, config, providerId: 'fal', provider: createFalProvider({ FAL_KEY: 'synthetic' }, transport), now: () => clock,
      newToken: () => 'claim', readGeneration: poll.read,
      readUpload: id => h.database.first<UploadRow>(`SELECT * FROM uploads WHERE id=${h.d1 ? '?' : '$1'}`, [id]), enqueuePoll: async () => {} })('generation')
    requests.length = 0
    const notify = vi.spyOn(notifications, 'notifyGenerationFinished')
    const deps: SinglePollDependencies = { providerId: 'fal', poll, submission,
      completion: h.d1 ? createD1GenerationCompletionStore(h.d1) : createPostgresGenerationCompletionStore(h.pool!),
      failure: h.d1 ? createD1GenerationFailureStore(h.d1) : createPostgresGenerationFailureStore(h.pool!),
      provider: createFalProvider({ FAL_KEY: 'synthetic' }, transport), outputTransport: transport, now: () => clock,
      writer: { async putStream(key, body) { objects.set(key, new Uint8Array(await new Response(body).arrayBuffer())); await putHook?.() },
        async putBytes(key, bytes) { objects.set(key, bytes); await putHook?.() } },
      objects: { async delete(key) { deleted.push(key); objects.delete(key) } },
      queue: { async enqueue(message, delay) { expect(delay).toBe(20); polls.push(message.generationId) } },
      notifications: { query: h.d1 ? createD1NotificationQueryStore(h.d1) : createPostgresNotificationQueryStore(h.pool!),
        email: { store: h.d1 ? createD1EmailOutboxStore(h.d1) : createPostgresEmailOutboxStore(h.pool!), config: () => null },
        adminEmails: () => [], chat: async () => {} } }
    return { h, deps, requests, polls, objects, deleted, notify, close,
      mode(value: string) { mode = value }, now(value: string) { clock = value },
      onStatus(hook: () => Promise<void>) { statusHook = hook }, onPut(hook: () => Promise<void>) { putHook = hook },
      fail(error: Error) { failure = error },
      run: () => pollSingleGeneration(deps, 'generation'),
      snapshot: async (): Promise<Record<string, unknown[]>> => ({ ...await recoveryStoreSnapshot(h), generation_submissions: await h.database.query('SELECT * FROM generation_submissions ORDER BY generation_id,stage') }),
    }
  } catch (error) { await close(); throw error }
}
for (const backend of ['d1', 'postgres'] as const) {
  it(`${backend}/pending只有真实touchCAS命中才续排，created45分钟失败原路退回并实际通知一次`, async () => {
    const f = await fixture(backend)
    try {
      expect(await f.run()).toBe('pending'); expect(f.polls).toEqual(['generation'])
      f.now('2035-06-01T00:46:00.000Z')
      expect(await f.run()).toBe('failed'); expect(f.notify).toHaveBeenCalledTimes(1)
      expect(await f.h.read({ userId: 'owner', orderId: 'missing', generationId: 'generation' })).toMatchObject({ balance: 20, ledger: 20, grants: 20 })
      await f.run(); expect(f.notify).toHaveBeenCalledTimes(1)
    } finally { await f.close() }
  })
  for (const mode of ['failed', 'unauthorized']) it(`${backend}/${mode}原生条件退款一次且完整通知`, async () => {
    const f = await fixture(backend)
    try {
      f.mode(mode)
      expect(await f.run()).toBe('failed')
      expect(await f.h.read({ userId: 'owner', orderId: 'missing', generationId: 'generation' })).toMatchObject({ balance: 20, ledger: 20, grants: 20 })
      expect(f.notify).toHaveBeenCalledTimes(1)
      await f.run(); expect(f.notify).toHaveBeenCalledTimes(1)
    } finally { await f.close() }
  })
  it(`${backend}/同request并发完成一赢家，合法同key输出不被loser删除`, async () => {
    const f = await fixture(backend)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let arrivals = 0
    const tasks: Promise<string>[] = []
    try {
      f.mode('completed'); f.onPut(async () => { arrivals++; await gate })
      for (let i = 0; i < 2; i++) tasks.push(f.run())
      const settled = Promise.allSettled(tasks)
      await expect.poll(() => arrivals, { timeout: 2_000 }).toBe(2)
      release()
      expect((await settled).map(result => result.status)).toEqual(['fulfilled', 'fulfilled'])
      expect(f.notify).toHaveBeenCalledTimes(1); expect(f.deleted).toEqual([])
      expect(f.objects.has('outputs/owner/generation.mp4')).toBe(true)
    } finally { release(); await Promise.allSettled(tasks); await f.close() }
  })
  it(`${backend}/status后request变化使touch真实CAS拒绝，零续排`, async () => {
    const f = await fixture(backend)
    try {
      f.onStatus(() => f.h.database.execute("UPDATE generations SET provider_request_id='changed' WHERE id='generation'").then(() => {}))
      await f.run(); expect(f.polls).toEqual([])
    } finally { await f.close() }
  })
  it(`${backend}/完成实际下载/写回与完整通知，重复终态不写对象`, async () => {
    const f = await fixture(backend)
    try {
      f.mode('completed')
      expect(await f.run()).toBe('succeeded')
      expect(f.objects.get('outputs/owner/generation.mp4')).toEqual(new TextEncoder().encode('movie'))
      expect(f.notify).toHaveBeenCalledTimes(1); expect(f.deleted).toEqual([])
      expect(await f.h.database.query('SELECT template,status FROM email_outbox')).toEqual([{ template: 'generation_succeeded', status: 'skipped' }])
      const before = await f.snapshot()
      await f.run(); expect(await f.snapshot()).toEqual(before); expect(f.notify).toHaveBeenCalledTimes(1)
    } finally { await f.close() }
  })
  it(`${backend}/PUT后失资格保费用并删除，不发送成功通知`, async () => {
    const f = await fixture(backend)
    try {
      f.mode('completed'); f.onPut(() => f.h.database.execute("UPDATE generations SET removed_at='removed' WHERE id='generation'").then(() => {}))
      expect(await f.run()).toBe('discarded'); expect(f.deleted).toEqual(['outputs/owner/generation.mp4'])
      expect(f.notify).not.toHaveBeenCalled(); expect(f.objects.size).toBe(0)
    } finally { await f.close() }
  })
  it(`${backend}/accepted错配/unknown/缺历史不触HTTP，legacy明确交回旧入口`, async () => {
    const f = await fixture(backend)
    try {
      const before = await f.snapshot()
      await f.h.database.execute("UPDATE generations SET provider_request_id='mismatch' WHERE id='generation'")
      expect(await f.run()).toBe('ineligible'); expect(f.requests).toEqual([])
      await f.h.database.execute("UPDATE generations SET provider_request_id='remote' WHERE id='generation'")
      await f.h.database.execute("UPDATE generation_submissions SET phase='unknown',request_id=NULL,result_meta=NULL,accepted_at=NULL WHERE generation_id='generation'")
      expect(await f.run()).toBe('ineligible'); expect(f.requests).toEqual([])
      await f.h.database.execute("DELETE FROM generation_submissions WHERE generation_id='generation'")
      expect(await f.run()).toBe('legacy'); expect(f.requests).toEqual([])
      expect((await f.snapshot()).credit_ledger).toEqual(before.credit_ledger)
    } finally { await f.close() }
  })
  it(`${backend}/next显式拒绝且原网络异常保持对象stack`, async () => {
    const f = await fixture(backend)
    try {
      const before = await f.snapshot(), provider = f.deps.provider
      f.deps.provider = { ...provider, status: async () => ({ state: 'pending', next: { requestId: 'paid-next', meta: {} } }) }
      await expect(f.run()).rejects.toThrow('cannot advance')
      expect(await f.snapshot()).toEqual(before); expect(f.polls).toEqual([])
      f.deps.provider = provider
      const error = new Error('original-network'), stack = error.stack
      f.fail(error); await expect(f.run()).rejects.toBe(error); expect(error.stack).toBe(stack)
    } finally { await f.close() }
  })
}
