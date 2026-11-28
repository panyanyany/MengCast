import { createServer } from 'node:http'
import { once } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { PlanConflict } from '../../src/server/generations/submission-store'
import { createD1AccountDeletionStore } from '../../src/server/platform/database/d1-account-deletion-store'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { runInitialSubmission, type InitialSubmissionDependencies } from '../../src/server/generations/initial-submission-service'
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
import { initialPlan, setupInitialSubmission } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import type { BusinessBackend } from './business-harness'

const now = '2035-06-03T00:00:00.000Z'
const frozenMeta = (scene: boolean) => scene
  ? ' { "stage":"scene", "generationId":"generation", "durationSeconds":5, "sourceVideoUrl":"https://frozen.example/source", "webhookUrl":"https://frozen.example/callback", "prompt":null }\n'
  : ' { "statusUrl":"https://frozen.example/status", "responseUrl":"https://frozen.example/result" }\n'
type Harness = Awaited<ReturnType<typeof setupInitialSubmission>>
/** 显式18表原生快照；期望只由已知命令和前态构造。 */
async function snapshot(h: Harness): Promise<Record<string, Record<string, unknown>[]>> {
  return { ...await recoveryStoreSnapshot(h), generation_submissions:
    await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage') }
}
/** 唯一本机HTTP端点接收实际POST；所有DB能力都是真实adapter。 */
async function fixture(backend: BusinessBackend, scene: boolean) {
  const h = await setupInitialSubmission(backend, scene)
  const captures: { body: string; endpoint: string | null; provider: string | null }[] = []
  let malformed = false
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    captures.push({ body: Buffer.concat(chunks).toString(), endpoint: request.headers['x-frozen-endpoint']?.toString() ?? null,
      provider: request.headers['x-frozen-provider']?.toString() ?? null })
    response.writeHead(202, { Connection: 'close', 'Content-Type': 'application/json' })
    response.end(malformed ? '{bad' : JSON.stringify({ requestId: 'remote', resultMeta: frozenMeta(scene) }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing local transport port')
  const plan = initialPlan(scene)
  const store = h.d1 ? createD1GenerationSubmissionStore(h.d1) : createPostgresGenerationSubmissionStore(h.pool!)
  const poll: string[] = []
  const prepareCurrent = vi.fn(async () => plan)
  const transportErrors: unknown[] = []
  const deps: InitialSubmissionDependencies = {
    store, prepareCurrent,
    start: h.d1 ? createD1GenerationStartStore(h.d1) : createPostgresGenerationStartStore(h.pool!),
    receipt: h.d1 ? createD1SubmissionReceiptStore(h.d1) : createPostgresSubmissionReceiptStore(h.pool!),
    unknown: h.d1 ? createD1SubmissionUnknownStore(h.d1) : createPostgresSubmissionUnknownStore(h.pool!),
    application: h.d1 ? createD1SubmissionApplicationStore(h.d1) : createPostgresSubmissionApplicationStore(h.pool!),
    async execute(row) {
      try {
        const response = await fetch(`http://127.0.0.1:${address.port}/submit`, { method: 'POST', body: row.raw_body,
          headers: { 'x-frozen-endpoint': row.endpoint!, 'x-frozen-provider': row.provider } })
        const result: unknown = await response.json()
        if (!result || typeof result !== 'object' || !('requestId' in result) || typeof result.requestId !== 'string'
          || !('resultMeta' in result) || typeof result.resultMeta !== 'string') throw new Error('Invalid fixture receipt')
        return { requestId: result.requestId, resultMeta: result.resultMeta }
      } catch (error) { transportErrors.push(error); throw error }
    },
    async enqueuePoll(id) { poll.push(id) }, now: () => now, newToken: () => 'token',
  }
  return { h, deps, plan, captures, poll, prepareCurrent, transportErrors,
    malformed() { malformed = true },
    async close() {
      const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      server.closeAllConnections()
      try { await closed } finally { await h.close() }
    },
  }
}
/** trigger只造成真实原生UPDATE异常，不替换store为fake。 */
async function rejectPhase(h: Harness, phase: string) {
  if (h.d1) await h.database.execute(`CREATE TRIGGER receipt_fault BEFORE UPDATE ON generation_submissions
    WHEN NEW.phase='${phase}' BEGIN SELECT RAISE(ABORT,'native-submission-${phase}'); END`)
  else {
    await h.database.execute(`CREATE FUNCTION receipt_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.phase='${phase}' THEN RAISE EXCEPTION 'native-submission-${phase}'; END IF; RETURN NEW; END $$`)
    await h.database.execute('CREATE TRIGGER receipt_fault BEFORE UPDATE ON generation_submissions FOR EACH ROW EXECUTE FUNCTION receipt_fault()')
  }
}
export function initialSubmissionServiceContract(backend: BusinessBackend) {
  for (const scene of [false, true]) describe(`${backend} ${scene ? 'scene' : 'single'} initial service`, () => {
    async function using(run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
      const f = await fixture(backend, scene)
      try { await run(f) } finally { await f.close() }
    }
    it('真实唯一start赢家实际POST一次，原冻结body与完整18表/三账相符', async () => {
      await using(async f => {
        const before = await snapshot(f.h)
        const outcomes = await Promise.all([runInitialSubmission(f.deps, 'generation'), runInitialSubmission(f.deps, 'generation')])
        expect(outcomes).toContain('polled')
        expect(f.captures).toEqual([{ body: f.plan.raw_body, endpoint: f.plan.endpoint, provider: f.plan.provider }])
        const { now: created_at, ...fields } = f.plan
        const meta = frozenMeta(scene)
        expect(await snapshot(f.h)).toEqual({ ...before,
          generations: before.generations.map(row => row.id === 'generation' ? { ...row, status: 'processing', attempts: 1,
            provider_request_id: 'remote', provider_meta: meta, started_at: now, updated_at: now } : row),
          generation_submissions: [{ ...fields, phase: 'accepted', claim_token: 'token', request_id: 'remote', result_meta: meta,
            accepted_at: now, retired_at: null, scene_cost_cents: null, created_at, updated_at: now }] })
        for (const [userId, generationId] of [['owner', 'generation'], ['other', 'other-generation']]) {
          expect(await f.h.read({ userId, orderId: 'missing', generationId })).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
        }
      })
    })
    it('两个不同当前plan真实并发，PlanConflict输家重读后只发送持久winner正文', async () => {
      await using(async f => {
        let releaseReads!: () => void, releasePrepared!: () => void, releaseConflict!: () => void
        const readsReady = new Promise<void>(resolve => { releaseReads = resolve })
        const preparedReady = new Promise<void>(resolve => { releasePrepared = resolve })
        const conflictReady = new Promise<void>(resolve => { releaseConflict = resolve })
        let reads = 0
        const conflicts: unknown[] = []
        const actual = f.deps.store
        const store: typeof actual = { ...actual,
          async readInitial(id) {
            const row = await actual.readInitial(id)
            const index = ++reads
            if (index === 2) releaseReads()
            if (index <= 2) await readsReady
            return row
          },
          async prepare(plan) {
            if (plan.plan_id !== 'plan') await preparedReady
            try { return await actual.prepare(plan) }
            catch (error) { conflicts.push(error); releaseConflict(); throw error }
            finally { if (plan.plan_id === 'plan') releasePrepared() }
          },
        }
        const execute: typeof f.deps.execute = async row => { await conflictReady; return f.deps.execute(row) }
        const alternate = { ...f.plan, plan_id: 'other-plan', raw_body: '{ "different":"current" }' }
        const results = await Promise.all([
          runInitialSubmission({ ...f.deps, store, execute }, 'generation'),
          runInitialSubmission({ ...f.deps, store, execute, prepareCurrent: async () => alternate }, 'generation'),
        ])
        expect(results).toContain('polled')
        expect(conflicts).toHaveLength(1)
        expect(conflicts[0]).toBeInstanceOf(PlanConflict)
        expect(f.captures).toEqual([{ body: f.plan.raw_body, endpoint: f.plan.endpoint, provider: f.plan.provider }])
        expect((await snapshot(f.h)).generation_submissions[0]).toMatchObject({ plan_id: 'plan', raw_body: f.plan.raw_body, phase: 'accepted' })
      })
    }, 30000)
    it('实际退休墓碑不prepare、execute或poll', async () => {
      await using(async f => {
        expect((await f.deps.store.prepare(f.plan)).kind).toBe('prepared')
        const deletion = f.h.d1 ? createD1AccountDeletionStore(f.h.d1) : createPostgresAccountDeletionStore(f.h.pool!)
        await deletion.commit({ expected: await deletion.preflight('owner'), emailHash: 'owner-hash', now })
        const before = await snapshot(f.h)
        expect(await runInitialSubmission(f.deps, 'generation')).toBe('ineligible')
        expect(f.prepareCurrent).not.toHaveBeenCalled()
        expect(f.captures).toEqual([])
        expect(f.poll).toEqual([])
        expect(await snapshot(f.h)).toEqual(before)
      })
    })
    it('真实HTTP完成前注销，迟到receipt只留最小事实且不poll或复活', async () => {
      await using(async f => {
        let retired: Awaited<ReturnType<typeof snapshot>> | undefined
        const execute: typeof f.deps.execute = async row => {
          const result = await f.deps.execute(row)
          const deletion = f.h.d1 ? createD1AccountDeletionStore(f.h.d1) : createPostgresAccountDeletionStore(f.h.pool!)
          await deletion.commit({ expected: await deletion.preflight('owner'), emailHash: 'owner-hash', now })
          retired = await snapshot(f.h)
          return result
        }
        expect(await runInitialSubmission({ ...f.deps, execute }, 'generation')).toBe('ineligible')
        if (!retired) throw new Error('Missing actual deletion snapshot')
        expect(await snapshot(f.h)).toEqual({ ...retired, generation_submissions: retired.generation_submissions.map(row => ({
          ...row, phase: 'accepted', request_id: 'remote', result_meta: null, accepted_at: now, updated_at: now })) })
        expect(f.captures).toHaveLength(1)
        expect(f.poll).toEqual([])
        expect(await f.h.database.first("SELECT id FROM generations WHERE id='generation'")).toBeNull()
      })
    })
    it('已冻结prepared不调用新prepare，accepted重投只恢复poll且18表零写', async () => {
      await using(async f => {
        expect((await f.deps.store.prepare(f.plan)).kind).toBe('prepared')
        f.prepareCurrent.mockRejectedValue(new Error('Current config must not be read'))
        expect(await runInitialSubmission(f.deps, 'generation')).toBe('polled')
        const before = await snapshot(f.h)
        expect(await runInitialSubmission({ ...f.deps }, 'generation')).toBe('polled')
        expect(f.prepareCurrent).not.toHaveBeenCalled()
        expect(f.captures).toHaveLength(1)
        expect(f.poll).toEqual(['generation', 'generation'])
        expect(await snapshot(f.h)).toEqual(before)
      })
    })
    it('真实execute解析原Error→unknown，后续不POST、不回queued且原错保持', async () => {
      await using(async f => {
        f.malformed()
        let failure: unknown
        try { await runInitialSubmission(f.deps, 'generation') } catch (error) { failure = error }
        expect(failure).toBeInstanceOf(SyntaxError)
        expect(failure).toBe(f.transportErrors[0])
        const before = await snapshot(f.h)
        expect(before.generations.find(row => row.id === 'generation')).toMatchObject({ status: 'processing', attempts: 1, provider_request_id: null })
        expect(before.generation_submissions[0]).toMatchObject({ phase: 'unknown', claim_token: 'token' })
        expect(await runInitialSubmission(f.deps, 'generation')).toBe('pending')
        expect(f.captures).toHaveLength(1)
        expect(await snapshot(f.h)).toEqual(before)
      })
    })
    it('markUnknown真实失败保原executeError并诊断次错，重投inflight不POST', async () => {
      await using(async f => {
        await rejectPhase(f.h, 'unknown')
        f.malformed()
        const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {})
        try {
          let failure: unknown
          try { await runInitialSubmission(f.deps, 'generation') } catch (error) { failure = error }
          expect(failure).toBe(f.transportErrors[0])
          expect(diagnostic).toHaveBeenCalledTimes(1)
          expect(diagnostic.mock.calls[0][1]).toBeInstanceOf(Error)
          expect(String(diagnostic.mock.calls[0][1])).toContain('native-submission-unknown')
          const before = await snapshot(f.h)
          expect(before.generation_submissions[0]).toMatchObject({ phase: 'inflight' })
          expect(await runInitialSubmission(f.deps, 'generation')).toBe('pending')
          expect(f.captures).toHaveLength(1)
          expect(await snapshot(f.h)).toEqual(before)
        } finally { diagnostic.mockRestore() }
      })
    })
    it('实际receipt写错保inflight与原错，已收远端响应也不重提', async () => {
      await using(async f => {
        await rejectPhase(f.h, 'accepted')
        const errors: unknown[] = []
        const receipt = f.deps.receipt
        f.deps.receipt = { async recordReceipt(command) {
          try { return await receipt.recordReceipt(command) } catch (error) { errors.push(error); throw error }
        } }
        let failure: unknown
        try { await runInitialSubmission(f.deps, 'generation') } catch (error) { failure = error }
        expect(failure).toBe(errors[0])
        expect(failure).toBeInstanceOf(Error)
        const before = await snapshot(f.h)
        expect(before.generation_submissions[0]).toMatchObject({ phase: 'inflight', request_id: null })
        expect(before.generations.find(row => row.id === 'generation')).toMatchObject({ status: 'processing', provider_request_id: null })
        expect(await runInitialSubmission(f.deps, 'generation')).toBe('pending')
        expect(f.captures).toHaveLength(1)
        expect(f.poll).toEqual([])
        expect(await snapshot(f.h)).toEqual(before)
      })
    })
    it('enqueue失败保accepted，新实例只恢复应用/poll，原接受时间与18表不改', async () => {
      await using(async f => {
        const failure = new Error('fixture-enqueue-failed')
        await expect(runInitialSubmission({ ...f.deps, enqueuePoll: async () => { throw failure } }, 'generation')).rejects.toBe(failure)
        const before = await snapshot(f.h)
        expect(before.generation_submissions[0]).toMatchObject({ phase: 'accepted', accepted_at: now })
        expect(await runInitialSubmission({ ...f.deps }, 'generation')).toBe('polled')
        expect(f.captures).toHaveLength(1)
        expect(f.poll).toEqual(['generation'])
        expect(await snapshot(f.h)).toEqual(before)
      })
    })
  })
}
