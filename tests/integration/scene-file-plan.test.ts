import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { SceneFilePlanConflict, type SceneFilePrepareCommand } from '../../src/server/generations/scene-file-store'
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
    await run(h)
  } finally { await h.close() }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} Files原生准备`, () => {
  it('真实scene资格首次冻结原文，仅新增一行，重放及read保原时间且不改变三账', async () => {
    await using(backend, async h => {
      const before = await snapshot(h), { expected_continuation_body: _continuation, now: created_at, ...fields } = command
      const expected = { ...fields, phase: 'prepared', claim_token: null, file_id: null, remote_expires_at: null,
        ready_checked_at: null, video_plan_id: null, retired_at: null, created_at, updated_at: created_at }
      expect(await factory(h).prepare(command)).toEqual({ kind: 'prepared', row: expected })
      expect(await snapshot(h)).toEqual({ ...before, generation_scene_files: [expected] })
      expect(await factory(h).prepare({ ...command, now: '2036' })).toEqual({ kind: 'existing', row: expected })
      expect(await factory(h).read('generation')).toEqual(expected)
      expect(await snapshot(h)).toEqual({ ...before, generation_scene_files: [expected] })
    })
  })
  const identityPatches: Array<Partial<SceneFilePrepareCommand>> = [{ scene_plan_id: 'other' }, { scene_request_id: 'other' }, { auth_identity: 'rotated-key' },
    { user_id: 'other' }, { expected_continuation_body: continuation + ' ' },
    { expected_continuation_body: continuation.replace('"durationSeconds":5', '"durationSeconds":6') }]
  for (const patch of identityPatches) it(`拒绝不匹配父身份:${JSON.stringify(patch)}`, async () => {
    await using(backend, async h => {
      const before = await snapshot(h)
      expect(await factory(h).prepare({ ...command, ...patch })).toEqual({ kind: 'ineligible' })
      expect(await snapshot(h)).toEqual(before)
    })
  })
  for (const sql of ["UPDATE users SET status='banned' WHERE id='owner'", "UPDATE uploads SET write_state='pending' WHERE user_id='owner'",
    "UPDATE uploads SET expired_at='expired' WHERE user_id='owner'", "UPDATE generations SET provider_request_id='other' WHERE id='generation'",
    "UPDATE generations SET provider_meta='{}' WHERE id='generation'", "UPDATE generations SET started_at='other' WHERE id='generation'",
    "UPDATE generations SET status='succeeded' WHERE id='generation'", "UPDATE generations SET refunded=1 WHERE id='generation'",
    "UPDATE generations SET removed_at='removed' WHERE id='generation'", "UPDATE generations SET expired_at='expired' WHERE id='generation'",
    "UPDATE generation_submissions SET phase='unknown',request_id=NULL,result_meta=NULL,accepted_at=NULL WHERE generation_id='generation'",
    "UPDATE generation_submissions SET retired_at='retired',endpoint=NULL,raw_body=NULL,continuation_body=NULL,result_meta=NULL WHERE generation_id='generation'"])
    it(`锁内资格拒绝:${sql}`, async () => {
      await using(backend, async h => {
        await h.database.execute(sql); const before = await snapshot(h)
        expect(await factory(h).prepare(command)).toEqual({ kind: 'ineligible' }); expect(await snapshot(h)).toEqual(before)
      })
    })
  it('冻结冲突不改metadata；非法单part/大小/散列在写入前失败', async () => {
    await using(backend, async h => {
      await factory(h).prepare(command); const before = await snapshot(h)
      const conflicts: Array<Partial<SceneFilePrepareCommand>> = [{ file_plan_id: 'changed' }, { raw_body: command.raw_body + ' ' }, { sha256: 'b'.repeat(64) }]
      for (const patch of conflicts) {
        await expect(factory(h).prepare({ ...command, ...patch })).rejects.toBeInstanceOf(SceneFilePlanConflict)
      }
      const invalid: Array<Partial<SceneFilePrepareCommand>> = [{ raw_body: '{"files":[]}' }, { byte_length: 67108865 }, { byte_length: 1.5 },
        { sha256: 'g'.repeat(64) }, { files_key: 'other-key' }, { media_type: 'video/mp4' }]
      for (const patch of invalid) {
        await expect(factory(h).prepare({ ...command, ...patch })).rejects.toBeInstanceOf(Error)
      }
      expect(await snapshot(h)).toEqual(before)
    })
  })
  it('真实尾故障保原driver对象与stack，整事务回滚且解除后同连接可重试', async () => {
    await using(backend, async h => {
      if (h.d1) await h.d1.prepare("CREATE TRIGGER reject_file AFTER INSERT ON generation_scene_files BEGIN SELECT RAISE(ABORT,'scene_file_tail'); END").run()
      else {
        await h.database.execute("CREATE FUNCTION reject_file() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'scene_file_tail'; END $$")
        await h.database.execute('CREATE TRIGGER reject_file AFTER INSERT ON generation_scene_files FOR EACH ROW EXECUTE FUNCTION reject_file()')
      }
      const before = await snapshot(h), errors: { error: unknown; stack: string | undefined }[] = []
      const observer = h.d1 ? observeRecoveryDriver(h) : null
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
      const error: unknown = await factory(native).prepare(command).catch(failure => failure)
      const actual = observer ? observer.errors[0] : errors[0]
      expect(actual?.stack).toBeTruthy(); expect(error).toBe(actual?.error)
      expect(error instanceof Error ? error.stack : undefined).toBe(actual?.stack)
      expect(await snapshot(h)).toEqual(before)
      await h.database.execute(h.d1 ? 'DROP TRIGGER reject_file' : 'DROP TRIGGER reject_file ON generation_scene_files')
      expect((await factory(h).prepare(command)).kind).toBe('prepared')
    })
  })
})

it('PG两个真实连接在owner锁后重核，只一个prepared，另一个只读existing', async () => {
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
      const first = factory({ pool: { connect: async () => { if (!a) throw new Error('Missing actual connection'); return a } } }).prepare(command)
      const second = factory({ pool: { connect: async () => { if (!b) throw new Error('Missing actual connection'); return b } } }).prepare(command)
      handedOff = true; settled = Promise.allSettled([first, second])
      await expect.poll(async () => (await h.pool!.query<{ waiting: number }>(
        "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE pid=ANY($1::int[]) AND wait_event_type='Lock'", [pids])).rows[0]!.waiting,
      { timeout: 5_000 }).toBe(2)
      await holder.query('COMMIT')
      const results = await Promise.all([first, second])
      expect(results.map(result => result.kind).sort()).toEqual(['existing', 'prepared'])
      const { expected_continuation_body: _continuation, now: created_at, ...fields } = command
      expect(await snapshot(h)).toEqual({ ...before, generation_scene_files: [{ ...fields, phase: 'prepared', claim_token: null,
        file_id: null, remote_expires_at: null, ready_checked_at: null, video_plan_id: null, retired_at: null, created_at, updated_at: created_at }] })
    } finally {
      try { await holder.query('ROLLBACK') } finally {
        holder.release()
        if (!handedOff) { a?.release(); b?.release() }
        await settled
      }
    }
  })
})
