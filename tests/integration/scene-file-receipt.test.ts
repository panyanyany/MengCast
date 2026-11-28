import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { SceneFileReceiptConflict, type SceneFileClaimCommand, type SceneFilePrepareCommand } from '../../src/server/generations/scene-file-store'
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
import { initialPlan, setupInitialSubmission } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'

type Harness = Awaited<ReturnType<typeof setupInitialSubmission>>
type Native = { d1?: D1Database; pool?: { connect(): Promise<PoolClient> } }
const factory = (h: Native) => h.d1 ? createD1SceneFileStore(h.d1) : createPostgresSceneFileStore(h.pool!)
const now = '2035-06-01T00:00:01.000Z'
const continuation = JSON.stringify({ stage: 'scene', generationId: 'generation', durationSeconds: 5,
  sourceVideoUrl: 'https://frozen.example/source', webhookUrl: 'https://frozen.example/callback', prompt: null,
  video: { model: 'frozen-model', resolution: 'frozen-resolution', prompt: 'frozen-prompt', routingOnly: ['frozen-route'] } })
const command: SceneFilePrepareCommand = { generation_id: 'generation', file_plan_id: 'file-plan', user_id: 'owner',
  scene_plan_id: 'plan', scene_request_id: 'scene-remote', auth_identity: 'fixture-version', files_key: 'generation:scene-file',
  file_name: 'scene.png', media_type: 'image/png', byte_length: 7, sha256: 'a'.repeat(64),
  raw_body: '{ "files": [{"name":"scene.png", "media_type":"image/png", "size":7}] }\n', expected_continuation_body: continuation, now }
/** 完整十九表，不把查询actual回填成期望。 */
async function snapshot(h: Harness): Promise<Record<string, Record<string, unknown>[]>> {
  return { ...await recoveryStoreSnapshot(h), generation_submissions: await h.database.query('SELECT * FROM generation_submissions ORDER BY generation_id,stage'),
    generation_scene_files: await h.database.query('SELECT * FROM generation_scene_files ORDER BY generation_id') }
}
/** 真实准入及scene prepare/start/receipt/apply，不裸INSERT Files或只改processing。 */
async function using(backend: 'd1' | 'postgres', run: (h: Harness) => Promise<void>) {
  const h = await setupInitialSubmission(backend, true)
  try {
    const initial = { ...initialPlan(true), continuation_body: continuation }
    const plan = h.d1 ? createD1GenerationSubmissionStore(h.d1) : createPostgresGenerationSubmissionStore(h.pool!)
    expect((await plan.prepare(initial)).kind).toBe('prepared')
    const start = h.d1 ? createD1GenerationStartStore(h.d1) : createPostgresGenerationStartStore(h.pool!)
    expect((await start.startPrepared({ generation_id: 'generation', stage: 'scene', plan_id: 'plan', claim_token: 'initial-token', now })).kind).toBe('started')
    const receipt = h.d1 ? createD1SubmissionReceiptStore(h.d1) : createPostgresSubmissionReceiptStore(h.pool!)
    expect((await receipt.recordReceipt({ generationId: 'generation', stage: 'scene', planId: 'plan', claimToken: 'initial-token',
      requestId: 'scene-remote', resultMeta: '{"stage":"scene"}', now })).kind).toBe('recorded')
    const apply = h.d1 ? createD1SubmissionApplicationStore(h.d1) : createPostgresSubmissionApplicationStore(h.pool!)
    expect((await apply.applyAccepted({ generationId: 'generation', stage: 'scene', planId: 'plan', claimToken: 'initial-token', now })).kind).toBe('applied')
    expect((await factory(h).prepare(command)).kind).toBe('prepared')
    expect((await factory(h).claim(claim)).kind).toBe('claimed')
    await run(h)
  } finally { await h.close() }
}
const claim: SceneFileClaimCommand = { generation_id: 'generation', file_plan_id: 'file-plan',
  auth_identity: 'fixture-version', claim_token: 'register-once', now: '2035-06-01T00:00:02.000Z' }
const receipt = { ...claim, file_id: 'remote-file', now: '2035-06-01T00:00:03.000Z' }
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} Files远端事实`, () => {
  it('registering只到unknown不回prepared；迟到ID补registered且同ID幂等异ID明确冲突', async () => {
    await using(backend, async h => {
      const before = await snapshot(h)
      expect(await factory(h).markUnknown(receipt)).toEqual({ kind: 'marked' })
      const unknown = { ...before, generation_scene_files: before.generation_scene_files.map(row => ({ ...row, phase: 'unknown', updated_at: receipt.now })) }
      expect(await snapshot(h)).toEqual(unknown)
      expect(await factory(h).markUnknown({ ...receipt, now: '2036' })).toEqual({ kind: 'existing' })
      expect(await factory(h).claim(claim)).toEqual({ kind: 'ineligible' })
      expect(await snapshot(h)).toEqual(unknown)
      expect(await factory(h).recordReceipt(receipt)).toEqual({ kind: 'recorded' })
      const registered = { ...before, generation_scene_files: before.generation_scene_files.map(row => ({ ...row,
        phase: 'registered', file_id: receipt.file_id, updated_at: receipt.now })) }
      expect(await snapshot(h)).toEqual(registered)
      expect(await factory(h).recordReceipt({ ...receipt, now: '2036' })).toEqual({ kind: 'existing' })
      expect(await factory(h).markUnknown(receipt)).toEqual({ kind: 'not_matched' })
      await expect(factory(h).recordReceipt({ ...receipt, file_id: 'different' })).rejects.toBeInstanceOf(SceneFileReceiptConflict)
      expect(await snapshot(h)).toEqual(registered)
    })
  })
  const mismatch: Array<Partial<typeof receipt>> = [{ file_plan_id: 'other' }, { auth_identity: 'rotated' }, { claim_token: 'other' }]
  for (const patch of mismatch) it(`错误注册身份不改事实:${JSON.stringify(patch)}`, async () => {
    await using(backend, async h => {
      const before = await snapshot(h)
      expect(await factory(h).recordReceipt({ ...receipt, ...patch })).toEqual({ kind: 'not_matched' })
      expect(await factory(h).markUnknown({ ...receipt, ...patch })).toEqual({ kind: 'not_matched' })
      expect(await snapshot(h)).toEqual(before)
    })
  })
  for (const sql of ["UPDATE generations SET removed_at='removed' WHERE id='generation'",
    "DELETE FROM generations WHERE id='generation'",
    "UPDATE generation_scene_files SET retired_at='retired',file_name=NULL,media_type=NULL,byte_length=NULL,sha256=NULL,raw_body=NULL,ready_checked_at=NULL",
    "UPDATE generation_scene_files SET phase='invalid'"]) it(`迟到file事实不复活来源或metadata:${sql}`, async () => {
    await using(backend, async h => {
      await h.database.execute(sql); const before = await snapshot(h)
      expect(await factory(h).recordReceipt(receipt)).toEqual({ kind: 'recorded' })
      expect(await snapshot(h)).toEqual({ ...before, generation_scene_files: before.generation_scene_files.map(row => ({ ...row,
        phase: row.phase === 'invalid' ? 'invalid' : 'registered', file_id: receipt.file_id, updated_at: receipt.now })) })
      expect(await factory(h).claim(claim)).toEqual({ kind: 'ineligible' })
    })
  })
  it('未领取prepared不记收据，空ID诊断原样拒绝', async () => {
    await using(backend, async h => {
      await h.database.execute("UPDATE generation_scene_files SET phase='prepared',claim_token=NULL")
      const before = await snapshot(h)
      expect(await factory(h).recordReceipt(receipt)).toEqual({ kind: 'not_matched' })
      expect(await factory(h).markUnknown(receipt)).toEqual({ kind: 'not_matched' })
      await expect(factory(h).recordReceipt({ ...receipt, file_id: '' })).rejects.toThrow('Invalid scene file receipt')
      expect(await snapshot(h)).toEqual(before)
    })
  })
  it('实际尾UPDATE故障不变unknown/receipt，保原driver身份stack且十九表回滚', async () => {
    await using(backend, async h => {
      if (h.d1) await h.d1.prepare("CREATE TRIGGER reject_receipt AFTER UPDATE ON generation_scene_files BEGIN SELECT RAISE(ABORT,'scene_receipt_tail'); END").run()
      else {
        await h.database.execute("CREATE FUNCTION reject_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'scene_receipt_tail'; END $$")
        await h.database.execute('CREATE TRIGGER reject_receipt AFTER UPDATE ON generation_scene_files FOR EACH ROW EXECUTE FUNCTION reject_receipt()')
      }
      const before = await snapshot(h)
      for (const method of ['markUnknown', 'recordReceipt'] as const) {
        const errors: { error: unknown; stack: string | undefined }[] = [], observer = h.d1 ? observeRecoveryDriver(h) : null
        const native: Native = observer?.native ?? { pool: { async connect() {
          const client = await h.pool!.connect()
          return new Proxy(client, { get(target, key) {
            if (key === 'query') return async (sql: string, parameters?: unknown[]) => {
              try { return await target.query(sql, parameters) }
              catch (error) { errors.push({ error, stack: error instanceof Error ? error.stack : undefined }); throw error }
            }
            const value = Reflect.get(target, key)
            return typeof value === 'function' ? value.bind(target) : value
          } })
        } } }
        const error: unknown = await factory(native)[method](receipt).catch(failure => failure)
        const actual = observer ? observer.errors[0] : errors[0]
        expect(actual?.stack).toBeTruthy(); expect(error).toBe(actual?.error)
        expect(error instanceof Error ? error.stack : undefined).toBe(actual?.stack)
        expect(await snapshot(h)).toEqual(before)
      }
      await h.database.execute(h.d1 ? 'DROP TRIGGER reject_receipt' : 'DROP TRIGGER reject_receipt ON generation_scene_files')
      expect(await factory(h).recordReceipt(receipt)).toEqual({ kind: 'recorded' })
    })
  })
})

it('PG两个实际连接receipt与unknown竞争，最终只保已知file不倒退', async () => {
  await using('postgres', async h => {
    const holder = await h.pool!.connect()
    let a: PoolClient | undefined, b: PoolClient | undefined, handedOff = false
    let settled: Promise<PromiseSettledResult<unknown>[]> | undefined
    try {
      a = await h.pool!.connect(); b = await h.pool!.connect()
      const pids = [(await a.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid,
        (await b.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid]
      await holder.query('BEGIN'); await holder.query("SELECT id FROM users WHERE id='owner' FOR UPDATE")
      const before = await snapshot(h)
      const first = factory({ pool: { connect: async () => { if (!a) throw new Error('Missing actual connection'); return a } } }).recordReceipt(receipt)
      const second = factory({ pool: { connect: async () => { if (!b) throw new Error('Missing actual connection'); return b } } }).markUnknown(receipt)
      handedOff = true; settled = Promise.allSettled([first, second])
      await expect.poll(async () => (await h.pool!.query<{ waiting: number }>(
        "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE pid=ANY($1::int[]) AND wait_event_type='Lock'", [pids])).rows[0]!.waiting,
      { timeout: 5_000 }).toBe(2)
      await holder.query('COMMIT')
      const [recorded, unknown] = await Promise.all([first, second])
      expect(recorded).toEqual({ kind: 'recorded' }); expect(['marked', 'not_matched']).toContain(unknown.kind)
      expect(await snapshot(h)).toEqual({ ...before, generation_scene_files: before.generation_scene_files.map(row => ({ ...row,
        phase: 'registered', file_id: receipt.file_id, updated_at: receipt.now })) })
    } finally {
      try { await holder.query('ROLLBACK') } finally {
        holder.release(); if (!handedOff) { a?.release(); b?.release() }; await settled
      }
    }
  })
})

it('PG两个实际file ID收据竞争只保一份，另一项精确Conflict不覆盖', async () => {
  await using('postgres', async h => {
    const holder = await h.pool!.connect()
    let a: PoolClient | undefined, b: PoolClient | undefined, handedOff = false
    let settled: Promise<PromiseSettledResult<unknown>[]> | undefined
    try {
      a = await h.pool!.connect(); b = await h.pool!.connect()
      const pids = [(await a.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid,
        (await b.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid]
      await holder.query('BEGIN'); await holder.query("SELECT id FROM users WHERE id='owner' FOR UPDATE")
      const before = await snapshot(h)
      const first = factory({ pool: { connect: async () => { if (!a) throw new Error('Missing actual connection'); return a } } }).recordReceipt({ ...receipt, file_id: 'remote-a' })
      const second = factory({ pool: { connect: async () => { if (!b) throw new Error('Missing actual connection'); return b } } }).recordReceipt({ ...receipt, file_id: 'remote-b' })
      handedOff = true; settled = Promise.allSettled([first, second])
      await expect.poll(async () => (await h.pool!.query<{ waiting: number }>(
        "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE pid=ANY($1::int[]) AND wait_event_type='Lock'", [pids])).rows[0]!.waiting,
      { timeout: 5_000 }).toBe(2)
      await holder.query('COMMIT')
      const results = await settled
      expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected'])
      for (const result of results) {
        if (result.status === 'fulfilled') expect(result.value).toEqual({ kind: 'recorded' })
        else expect(result.reason).toBeInstanceOf(SceneFileReceiptConflict)
      }
      const possibilities = ['remote-a', 'remote-b'].map(file_id => ({ ...before,
        generation_scene_files: before.generation_scene_files.map(row => ({ ...row, phase: 'registered', file_id, updated_at: receipt.now })) }))
      expect(possibilities).toContainEqual(await snapshot(h))
    } finally {
      try { await holder.query('ROLLBACK') } finally {
        holder.release(); if (!handedOff) { a?.release(); b?.release() }; await settled
      }
    }
  })
})
