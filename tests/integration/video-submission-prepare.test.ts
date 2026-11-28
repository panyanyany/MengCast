import { describe, expect, it, vi } from 'vitest'
import type { PoolClient } from 'pg'
import { type VideoPrepareCommand, VideoPlanConflict } from '../../src/server/generations/video-submission-store'
import { createD1VideoSubmissionStore } from '../../src/server/platform/database/d1-video-submission-store'
import { createPostgresVideoSubmissionStore } from '../../src/server/platform/database/postgres-video-submission-store'
import { sceneFileFixture, sceneContinuation } from './scene-file-service-fixture'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'

type Native = { d1?: D1Database; pool?: { connect(): Promise<PoolClient> } }
const factory = (h: Native) => h.d1 ? createD1VideoSubmissionStore(h.d1) : createPostgresVideoSubmissionStore(h.pool!)
const now = '2035-06-01T00:00:04.000Z'
const frozen = JSON.stringify({ ...JSON.parse(sceneContinuation), costs: { sceneCents: 4, videoCents: 25 } })
const body = '{"model":"frozen-model","input":{"type":"reference","prompt":"frozen-prompt","references":[{"role":"reference_image","file_id":"file"},{"role":"reference_video","url":"https://frozen.example/source"}]},"parameters":{"duration":5,"resolution":"frozen-resolution","aspect_ratio":"auto","generate_audio":false,"n":1},"webhook_url":"https://frozen.example/callback"}'
/** 复用真实scene执行/收据/live应用和自有HTTP Files ready，不裸INSERT ready资格。 */
async function fixture(backend: 'd1' | 'postgres') {
  const f = await sceneFileFixture(backend)
  try {
    expect((await f.run()).kind).toBe('ready')
    await f.h.database.execute(`UPDATE generation_submissions SET continuation_body=${backend === 'd1' ? '?' : '$1'} WHERE stage='scene'`, [frozen])
    const command: VideoPrepareCommand = { generation_id: 'generation', user_id: 'owner', plan_id: 'video-plan', scene_plan_id: 'plan',
      scene_request_id: 'scene-remote', file_plan_id: 'plan:scene-file', file_id: 'file', auth_identity: f.identity,
      expected_continuation_body: frozen, actual_scene_cost_cents: null, now }
    return { ...f, command, store: factory(f.h) }
  } catch (error) { await f.close(); throw error }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} 第二阶段不可变准备与Files链接`, () => {
  it('原生资格下冻结精确body/成本并原子链接，完整十九表只增加video责任和本代link', async () => {
    const f = await fixture(backend)
    try {
      const before = await f.snapshot(), calls = f.captured.length
      const expected = { generation_id: 'generation', stage: 'video', plan_id: 'video-plan', user_id: 'owner', provider: 'yir', schema_version: 1,
        endpoint: 'https://gateway.yir.ai/v1/videos/generations', raw_body: body, auth_identity: f.identity, idempotency_key: 'generation',
        continuation_body: null, scene_cost_cents: 4, phase: 'prepared', claim_token: null, request_id: null, result_meta: null,
        accepted_at: null, retired_at: null, created_at: now, updated_at: now }
      expect(await f.store.prepare(f.command)).toEqual({ kind: 'prepared', row: expected })
      const after = { ...before, generation_submissions: [...before.generation_submissions, expected],
        generation_scene_files: before.generation_scene_files.map(row => ({ ...row, video_plan_id: 'video-plan', updated_at: now })) }
      expect(await f.snapshot()).toEqual(after)
      expect(await f.store.readVideo('generation')).toEqual(expected)
      expect(await f.store.prepare(f.command)).toEqual({ kind: 'existing', row: expected })
      await expect(f.store.prepare({ ...f.command, actual_scene_cost_cents: 3 })).rejects.toBeInstanceOf(VideoPlanConflict)
      await expect(f.store.prepare({ ...f.command, plan_id: 'other-plan' })).rejects.toBeInstanceOf(VideoPlanConflict)
      expect(await f.snapshot()).toEqual(after); expect(f.captured).toHaveLength(calls)
      if (f.h.d1) expect(await f.h.database.query('SELECT * FROM generation_start_guard')).toEqual([])
    } finally { await f.close() }
  })
  it('实际0优先于冻结fallback；并发只创建一份prepared，另一个只能观察existing', async () => {
    const f = await fixture(backend)
    try {
      const results = await Promise.all([f.store.prepare({ ...f.command, actual_scene_cost_cents: 0 }),
        f.store.prepare({ ...f.command, actual_scene_cost_cents: 0 })])
      expect(results.map(row => row.kind).sort()).toEqual(['existing','prepared'])
      expect((await f.store.readVideo('generation'))?.scene_cost_cents).toBe(0)
      expect(await f.h.database.query("SELECT plan_id FROM generation_submissions WHERE stage='video'")).toEqual([{ plan_id: 'video-plan' }])
    } finally { await f.close() }
  })
  it('历史缺估算且实际也未知明确诊断，不能回读site猜成本；实际金额允许旧continuation', async () => {
    const f = await fixture(backend)
    try {
      await f.h.database.execute(`UPDATE generation_submissions SET continuation_body=${backend === 'd1' ? '?' : '$1'} WHERE stage='scene'`, [sceneContinuation])
      const before = await f.snapshot(), command = { ...f.command, expected_continuation_body: sceneContinuation }
      await expect(f.store.prepare(command)).rejects.toThrow('Frozen Yir scene cost is unavailable')
      expect(await f.snapshot()).toEqual(before)
      expect((await f.store.prepare({ ...command, actual_scene_cost_cents: 7 })).kind).toBe('prepared')
      expect((await f.store.readVideo('generation'))?.scene_cost_cents).toBe(7)
    } finally { await f.close() }
  })
  const mismatch: Array<Partial<VideoPrepareCommand>> = [{ user_id: 'other' }, { scene_plan_id: 'other' }, { scene_request_id: 'other' },
    { file_plan_id: 'other' }, { file_id: 'other' }, { auth_identity: 'rotated' }, { expected_continuation_body: frozen + ' ' },
    { now: '2035-06-01T00:10:00.000Z' }]
  for (const patch of mismatch) it(`本代完整身份不符零写:${JSON.stringify(patch)}`, async () => {
    const f = await fixture(backend)
    try { const before = await f.snapshot(); expect(await f.store.prepare({ ...f.command, ...patch })).toEqual({ kind: 'ineligible' }); expect(await f.snapshot()).toEqual(before) }
    finally { await f.close() }
  })
  for (const sql of ["UPDATE users SET status='banned' WHERE id='owner'", "UPDATE uploads SET write_state='pending' WHERE user_id='owner'",
    "UPDATE uploads SET expired_at='expired' WHERE user_id='owner'", "UPDATE generations SET provider_request_id='other' WHERE id='generation'",
    "UPDATE generations SET provider_meta='{}' WHERE id='generation'", "UPDATE generations SET started_at='other' WHERE id='generation'",
    "UPDATE generations SET removed_at='removed' WHERE id='generation'", "UPDATE generations SET refunded=1 WHERE id='generation'",
    "UPDATE generations SET status='failed' WHERE id='generation'", "UPDATE generations SET expired_at='expired' WHERE id='generation'",
    "UPDATE generation_submissions SET phase='unknown',request_id=NULL,result_meta=NULL,accepted_at=NULL WHERE stage='scene'",
    "UPDATE generation_submissions SET retired_at='retired',endpoint=NULL,raw_body=NULL,continuation_body=NULL,result_meta=NULL WHERE stage='scene'",
    "UPDATE generation_scene_files SET phase='invalid'", "UPDATE generation_scene_files SET file_id='changed'",
    "UPDATE generation_scene_files SET retired_at='retired',file_name=NULL,media_type=NULL,byte_length=NULL,sha256=NULL,raw_body=NULL,ready_checked_at=NULL"])
    it(`当前父链失资格零写:${sql}`, async () => {
      const f = await fixture(backend)
      try { await f.h.database.execute(sql); const before = await f.snapshot(); expect(await f.store.prepare(f.command)).toEqual({ kind: 'ineligible' }); expect(await f.snapshot()).toEqual(before) }
      finally { await f.close() }
    })
  it('Files尾触发器原驱动错误对象/stack不包装，video INSERT与link全回滚', async () => {
    const f = await fixture(backend)
    try {
      const before = await f.snapshot(), observer = observeRecoveryDriver(f.h)
      // pool.connect的Promise结果需单独透明观测client.query，不能只包装Pool本身自证原错。
      const native: Native = f.h.d1 ? observer.native : { pool: { async connect() {
        const client = await f.h.pool!.connect()
        return new Proxy(client, { get(target, key) {
          if (key === 'query') return async (sql: string, parameters?: unknown[]) => {
            try { return await target.query(sql, parameters) }
            catch (error) {
              observer.errors.push({ method: 'query', error, stack: error instanceof Error ? error.stack : undefined })
              throw error
            }
          }
          const value = Reflect.get(target, key)
          return typeof value === 'function' ? value.bind(target) : value
        } })
      } } }
      if (backend === 'd1') await f.h.database.execute(`CREATE TRIGGER video_link_probe AFTER UPDATE OF video_plan_id ON generation_scene_files
        BEGIN SELECT RAISE(ABORT,'video link tail probe'); END`)
      else {
        await f.h.database.execute(`CREATE FUNCTION video_link_probe_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'video link tail probe'; END $$`)
        await f.h.database.execute(`CREATE TRIGGER video_link_probe AFTER UPDATE OF video_plan_id ON generation_scene_files FOR EACH ROW EXECUTE FUNCTION video_link_probe_fn()`)
      }
      try {
        const error: unknown = await factory(native).prepare(f.command).catch(failure => failure)
        expect(error).toBeInstanceOf(Error); expect(observer.errors.length).toBeGreaterThan(0)
        expect(error).toBe(observer.errors[0]?.error)
        expect(observer.errors[0]?.stack).toBeTruthy()
        expect(error instanceof Error ? error.stack : undefined).toBe(observer.errors[0]?.stack)
        expect(await f.snapshot()).toEqual(before)
        if (f.h.d1) expect(await f.h.database.query('SELECT * FROM generation_start_guard')).toEqual([])
      } finally {
        await f.h.database.execute(`DROP TRIGGER video_link_probe${backend === 'postgres' ? ' ON generation_scene_files' : ''}`)
        if (backend === 'postgres') await f.h.database.execute('DROP FUNCTION video_link_probe_fn()')
      }
      expect((await f.store.prepare(f.command)).kind).toBe('prepared')
    } finally { await f.close() }
  })
})
for (const sql of ["UPDATE generations SET removed_at='removed-after-read' WHERE id='generation'",
  "UPDATE generation_scene_files SET retired_at='retired',file_name=NULL,media_type=NULL,byte_length=NULL,sha256=NULL,raw_body=NULL,ready_checked_at=NULL"])
  it(`D1真实预读后失资格，批内重新核验无孤立video:${sql}`, async () => {
    const f = await fixture('d1'), db = f.h.d1!, prepare = db.prepare.bind(db)
    let entered = false, release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(db, 'prepare').mockImplementation(query => {
      const statement = prepare(query)
      if (query !== 'SELECT * FROM generation_scene_files WHERE generation_id=?') return statement
      const bind = statement.bind.bind(statement)
      vi.spyOn(statement, 'bind').mockImplementation((...args) => {
        const bound = bind(...args), first = bound.first.bind(bound)
        vi.spyOn(bound, 'first').mockImplementation(async function<T = unknown>(column?: string): Promise<T | null> {
          const row = column === undefined ? await first<T>() : await first<T>(column)
          entered = true; await gate; return row
        })
        return bound
      })
      return statement
    })
    const pending = f.store.prepare(f.command), settled = pending.then(value => ({ value }), error => ({ error }))
    try {
      await expect.poll(() => entered, { timeout: 2_000 }).toBe(true)
      await f.h.database.execute(sql); const before = await f.snapshot()
      release(); expect(await pending).toEqual({ kind: 'ineligible' }); expect(await f.snapshot()).toEqual(before)
      expect(await f.h.database.query('SELECT * FROM generation_start_guard')).toEqual([])
    } finally { release(); await settled; vi.restoreAllMocks(); await f.close() }
  })
it('PG实际PID等待owner锁后重核已提交封禁，无video孤立责任或Files链接', async () => {
  const f = await fixture('postgres'), holder = await f.h.pool!.connect()
  let connection: PoolClient | undefined, handedOff = false, settled: Promise<unknown> | undefined
  try {
    const before = await f.snapshot()
    connection = await f.h.pool!.connect()
    const pid = (await connection.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
    await holder.query('BEGIN'); await holder.query("SELECT id FROM users WHERE id='owner' FOR UPDATE")
    const pending = factory({ pool: { connect: async () => {
      if (!connection) throw new Error('Missing actual connection'); return connection
    } } }).prepare(f.command)
    handedOff = true; settled = pending.then(value => ({ value }), error => ({ error }))
    await expect.poll(async () => (await f.h.pool!.query<{ waiting: number }>(
      "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock'", [pid])).rows[0]!.waiting,
    { timeout: 5_000 }).toBe(1)
    await holder.query("UPDATE users SET status='banned' WHERE id='owner'"); await holder.query('COMMIT')
    expect(await pending).toEqual({ kind: 'ineligible' })
    expect(await f.snapshot()).toEqual({ ...before, users: before.users.map(row => row.id === 'owner' ? { ...row, status: 'banned' } : row) })
  } finally {
    try { await holder.query('ROLLBACK') }
    finally { holder.release(); if (!handedOff) connection?.release(); await settled; await f.close() }
  }
})
