import { describe, expect, it, vi } from 'vitest'
import type { PoolClient } from 'pg'
import { SceneFileExpiryConflict, type SceneFileReadyCommand, type SceneFileClaimCommand, type SceneFilePrepareCommand } from '../../src/server/generations/scene-file-store'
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
    const initialReceipt = h.d1 ? createD1SubmissionReceiptStore(h.d1) : createPostgresSubmissionReceiptStore(h.pool!)
    expect((await initialReceipt.recordReceipt({ generationId: 'generation', stage: 'scene', planId: 'plan', claimToken: 'initial-token',
      requestId: 'scene-remote', resultMeta: '{"stage":"scene"}', now })).kind).toBe('recorded')
    const apply = h.d1 ? createD1SubmissionApplicationStore(h.d1) : createPostgresSubmissionApplicationStore(h.pool!)
    expect((await apply.applyAccepted({ generationId: 'generation', stage: 'scene', planId: 'plan', claimToken: 'initial-token', now })).kind).toBe('applied')
    expect((await factory(h).prepare(command)).kind).toBe('prepared')
    expect((await factory(h).claim(claim)).kind).toBe('claimed')
    expect((await factory(h).recordReceipt(receipt)).kind).toBe('recorded')
    await run(h)
  } finally { await h.close() }
}
const claim: SceneFileClaimCommand = { generation_id: 'generation', file_plan_id: 'file-plan',
  auth_identity: 'fixture-version', claim_token: 'register-once', now: '2035-06-01T00:00:02.000Z' }
const receipt = { ...claim, file_id: 'remote-file', now: '2035-06-01T00:00:03.000Z' }
const ready: SceneFileReadyCommand = { ...receipt, remote_status: 'ready', expires_at: Date.UTC(2035, 5, 1, 0, 10) / 1000,
  now: '2035-06-01T00:00:04.000Z', checked_at: '2035-06-01T00:00:04.000Z' }
const expiry = '2035-06-01T00:10:00.000Z'
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} Files原生ready证明`, () => {
  it('实际snapshot字段边界严格秒转ISO，原生ready首次记录且相同证明不刷新', async () => {
    await using(backend, async h => {
      const before = await snapshot(h), expected = { ...before.generation_scene_files[0]!, phase: 'ready',
        remote_expires_at: expiry, ready_checked_at: ready.checked_at, updated_at: ready.now }
      expect(await factory(h).recordReady(ready)).toEqual({ kind: 'recorded', row: expected })
      expect(await snapshot(h)).toEqual({ ...before, generation_scene_files: [expected] })
      expect(await factory(h).recordReady({ ...ready, now: '2035-06-01T00:01:00.000Z', checked_at: '2035-06-01T00:01:00.000Z' }))
        .toEqual({ kind: 'existing', row: expected })
      expect(await snapshot(h)).toEqual({ ...before, generation_scene_files: [expected] })
      await expect(factory(h).recordReady({ ...ready, expires_at: ready.expires_at + 1 })).rejects.toBeInstanceOf(SceneFileExpiryConflict)
      expect(await snapshot(h)).toEqual({ ...before, generation_scene_files: [expected] })
    })
  })
  it('非ready/缺失或字符串秒/分数/无效日期/不在未来不制造TTL，全部十九表零写', async () => {
    await using(backend, async h => {
      const before = await snapshot(h), store = factory(h)
      const invalid: Array<Record<string, unknown>> = [{ remote_status: 'processing' }, { expires_at: null }, { expires_at: '2064269400' },
        { expires_at: 1.5 }, { expires_at: Infinity }, { expires_at: Number.MAX_SAFE_INTEGER }, { checked_at: 'bad' },
        { checked_at: '2035-06-01T00:00:04Z' }, { expires_at: Date.parse(ready.checked_at) / 1000 },
        { expires_at: Date.parse(ready.checked_at) / 1000 - 1 }, { now: 'different' }]
      for (const patch of invalid) {
        // 反射仅向runtime guard传入故意非法值，不用as掩盖调用类型。
        await expect(Reflect.apply(store.recordReady, store, [{ ...ready, ...patch }])).rejects.toThrow('Invalid scene file ready proof')
      }
      expect(await snapshot(h)).toEqual(before)
    })
  })
  const mismatch: Array<Partial<SceneFileReadyCommand>> = [{ generation_id: 'missing' }, { file_plan_id: 'other' },
    { auth_identity: 'rotated-key' }, { claim_token: 'other' }, { file_id: 'other' }]
  for (const patch of mismatch) it(`错误本代身份不记ready:${JSON.stringify(patch)}`, async () => {
    await using(backend, async h => {
      const before = await snapshot(h)
      expect(await factory(h).recordReady({ ...ready, ...patch })).toEqual({ kind: 'ineligible' }); expect(await snapshot(h)).toEqual(before)
    })
  })
  for (const sql of ["UPDATE users SET status='banned' WHERE id='owner'", "UPDATE uploads SET write_state='pending' WHERE user_id='owner'",
    "UPDATE uploads SET expired_at='expired' WHERE user_id='owner'", "UPDATE generations SET provider_request_id='other' WHERE id='generation'",
    "UPDATE generations SET provider_meta='{}' WHERE id='generation'", "UPDATE generations SET started_at='other' WHERE id='generation'",
    "UPDATE generations SET status='failed' WHERE id='generation'", "UPDATE generations SET refunded=1 WHERE id='generation'",
    "UPDATE generations SET removed_at='removed' WHERE id='generation'", "UPDATE generations SET expired_at='expired' WHERE id='generation'",
    "UPDATE generation_submissions SET retired_at='retired',endpoint=NULL,raw_body=NULL,continuation_body=NULL,result_meta=NULL WHERE generation_id='generation'",
    "UPDATE generation_scene_files SET phase='invalid'",
    "UPDATE generation_scene_files SET retired_at='retired',file_name=NULL,media_type=NULL,byte_length=NULL,sha256=NULL,raw_body=NULL,ready_checked_at=NULL"])
    it(`父资格或墓碑拒绝ready:${sql}`, async () => {
      await using(backend, async h => {
        await h.database.execute(sql); const before = await snapshot(h)
        expect(await factory(h).recordReady(ready)).toEqual({ kind: 'ineligible' }); expect(await snapshot(h)).toEqual(before)
      })
    })
  it('真实ready UPDATE尾故障保原driver对象与stack且全回滚', async () => {
    await using(backend, async h => {
      if (h.d1) await h.d1.prepare("CREATE TRIGGER reject_ready AFTER UPDATE ON generation_scene_files BEGIN SELECT RAISE(ABORT,'scene_ready_tail'); END").run()
      else {
        await h.database.execute("CREATE FUNCTION reject_ready() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'scene_ready_tail'; END $$")
        await h.database.execute('CREATE TRIGGER reject_ready AFTER UPDATE ON generation_scene_files FOR EACH ROW EXECUTE FUNCTION reject_ready()')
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
      const error: unknown = await factory(native).recordReady(ready).catch(failure => failure), actual = observer ? observer.errors[0] : errors[0]
      expect(actual?.stack).toBeTruthy(); expect(error).toBe(actual?.error)
      expect(error instanceof Error ? error.stack : undefined).toBe(actual?.stack)
      expect(await snapshot(h)).toEqual(before)
      await h.database.execute(h.d1 ? 'DROP TRIGGER reject_ready' : 'DROP TRIGGER reject_ready ON generation_scene_files')
      expect((await factory(h).recordReady(ready)).kind).toBe('recorded')
    })
  })
})

it('PG两个实际连接等待父锁后只一次ready写入，另一相同证明existing', async () => {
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
      const first = factory({ pool: { connect: async () => { if (!a) throw new Error('Missing actual connection'); return a } } }).recordReady(ready)
      const second = factory({ pool: { connect: async () => { if (!b) throw new Error('Missing actual connection'); return b } } }).recordReady(ready)
      handedOff = true; settled = Promise.allSettled([first, second])
      await expect.poll(async () => (await h.pool!.query<{ waiting: number }>(
        "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE pid=ANY($1::int[]) AND wait_event_type='Lock'", [pids])).rows[0]!.waiting,
      { timeout: 5_000 }).toBe(2)
      await holder.query('COMMIT')
      const results = await Promise.all([first, second])
      expect(results.map(result => result.kind).sort()).toEqual(['existing', 'recorded'])
      expect(await snapshot(h)).toEqual({ ...before, generation_scene_files: [{ ...before.generation_scene_files[0]!,
        phase: 'ready', remote_expires_at: expiry, ready_checked_at: ready.checked_at, updated_at: ready.now }] })
    } finally {
      try { await holder.query('ROLLBACK') } finally {
        holder.release()
        if (!handedOff) { a?.release(); b?.release() }
        await settled
      }
    }
  })
})

it('D1真实旧ready预读被暂停后移除提交，最终UPDATE不写ready', async () => {
  await using('d1', async h => {
    const db = h.d1!
    let entered = false, release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const prepare = db.prepare.bind(db)
    vi.spyOn(db, 'prepare').mockImplementation(sql => {
      const statement = prepare(sql)
      if (!sql.includes('SELECT f.*,s.continuation_body AS frozen_continuation')) return statement
      const bind = statement.bind.bind(statement)
      vi.spyOn(statement, 'bind').mockImplementation((...args) => {
        const bound = bind(...args), first = bound.first.bind(bound)
        // bind返回新Stmt：暂停真实bound.first结果，不伪造SQL或行。
        vi.spyOn(bound, 'first').mockImplementation(async function<T = unknown>(column?: string): Promise<T | null> {
          const result = column === undefined ? await first<T>() : await first<T>(column)
          entered = true; await gate; return result
        })
        return bound
      })
      return statement
    })
    const pending = factory(h).recordReady(ready)
    const settled = pending.then(result => ({ result }), error => ({ error }))
    try {
      await expect.poll(() => entered, { timeout: 2_000 }).toBe(true)
      await h.database.execute("UPDATE generations SET removed_at='removed-after-read' WHERE id='generation'")
      const before = await snapshot(h)
      release()
      expect(await pending).toEqual({ kind: 'ineligible' })
      expect(await snapshot(h)).toEqual(before)
    } finally { release(); await settled; vi.restoreAllMocks() }
  })
})
