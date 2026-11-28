import type { VideoStartCommand } from '../../src/server/generations/video-submission-store'
import { describe, expect, it, vi } from 'vitest'
import type { PoolClient } from 'pg'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { Socket } from 'node:net'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'
import { videoFixture as fixture, videoStore as factory, videoStartNow as now, type VideoNative as Native } from './video-submission-fixture'

for (const backend of ['d1', 'postgres'] as const) describe(`${backend} video唯一付费前持久gate`, () => {
  it('实际ready GET后并发仅一UPDATE赢家，由返回原字节授权自有HTTP只POST一次', async () => {
    const f = await fixture(backend), sockets = new Set<Socket>(), posts: { body: string; key: string | string[] | undefined }[] = []
    const server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk))
        if (request.method !== 'POST' || request.url !== '/v1/videos/generations') { response.statusCode = 404; response.end(); return }
        posts.push({ body: Buffer.concat(chunks).toString(), key: request.headers['idempotency-key'] }); response.end('{"id":"video-remote"}')
      })().catch(() => response.destroy())
    })
    server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
    try {
      server.listen(0, '127.0.0.1'); await once(server, 'listening')
      const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing own HTTP address')
      const origin = `http://127.0.0.1:${address.port}`, before = await f.snapshot()
      const results = await Promise.all(['video-token','other-token'].map(async claim_token => {
        const current = await f.deps.provider.get('file', f.identity, { name: 'scene-generation.png', mediaType: 'image/png', byteLength: 7 })
        expect(current.status).toBe('ready'); expect(current.expiresAt).toBe(f.expiry)
        const result = await f.store.startPrepared({ ...f.command, claim_token })
        if (result.kind === 'started') {
          expect(result.row.endpoint).toBe('https://gateway.yir.ai/v1/videos/generations')
          expect(result.row.idempotency_key).toBe('generation'); expect(result.row.scene_cost_cents).toBe(7)
          const response = await fetch(new URL('/v1/videos/generations', origin), { method: 'POST', body: result.row.raw_body,
            headers: { 'Idempotency-Key': result.row.idempotency_key! } })
          expect(await response.json()).toEqual({ id: 'video-remote' })
        }
        return result
      }))
      expect(results.map(result => result.kind).sort()).toEqual(['ineligible','started'])
      const winner = results.find(result => result.kind === 'started')
      if (!winner || winner.kind !== 'started') throw new Error('Missing actual start winner')
      expect(posts).toEqual([{ body: before.generation_submissions.find(row => row.stage === 'video')!.raw_body, key: 'generation' }])
      expect(await f.snapshot()).toEqual({ ...before, generation_submissions: before.generation_submissions.map(row => row.stage === 'video'
        ? { ...row, phase: 'inflight', claim_token: winner.row.claim_token, updated_at: now } : row) })
      expect(await f.store.startPrepared({ ...f.command, claim_token: winner.row.claim_token! })).toEqual({ kind: 'ineligible' })
      expect(posts).toHaveLength(1)
    } finally {
      const done = server.listening ? new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) : Promise.resolve()
      for (const socket of sockets) socket.destroy()
      try { await done } finally { await f.close() }
    }
  })
  const wrong: Array<Partial<VideoStartCommand>> = [{ plan_id: 'other' }, { auth_identity: 'rotated' }, { file_plan_id: 'other' },
    { file_id: 'other' }, { expires_at: 2064269401 }, { now: '2035-06-01T00:10:00.000Z', checked_at: '2035-06-01T00:10:00.000Z', expires_at: 2064270001 }]
  for (const patch of wrong) it(`本代或实际expiry不符零写:${JSON.stringify(patch)}`, async () => {
    const f = await fixture(backend)
    try { const before = await f.snapshot(); expect(await f.store.startPrepared({ ...f.command, ...patch })).toEqual({ kind: 'ineligible' }); expect(await f.snapshot()).toEqual(before) }
    finally { await f.close() }
  })
  it('无效root Unix/时间关系明确诊断，历史证明不刷新成新租约', async () => {
    const f = await fixture(backend)
    try {
      const before = await f.snapshot()
      for (const patch of [{ expires_at: -1 }, { expires_at: NaN }, { expires_at: 1.2 }, { expires_at: 0 },
        { expires_at: Date.parse(now) / 1000 }, { checked_at: 'bad' }, { checked_at: '2035-06-01T00:00:04.000Z' }, { claim_token: '' }])
        await expect(f.store.startPrepared({ ...f.command, ...patch })).rejects.toThrow()
      expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  for (const sql of ["UPDATE users SET status='banned' WHERE id='owner'", "UPDATE uploads SET write_state='pending' WHERE user_id='owner'",
    "UPDATE uploads SET expired_at='expired' WHERE user_id='owner'", "UPDATE generations SET provider_request_id='other' WHERE id='generation'",
    "UPDATE generations SET provider_meta='{}' WHERE id='generation'", "UPDATE generations SET started_at='other' WHERE id='generation'",
    "UPDATE generations SET removed_at='removed' WHERE id='generation'", "UPDATE generations SET refunded=1 WHERE id='generation'",
    "UPDATE generations SET created_at='2035-05-31T00:00:00.000Z' WHERE id='generation'",
    "UPDATE generations SET status='failed' WHERE id='generation'", "UPDATE generations SET expired_at='expired' WHERE id='generation'",
    "UPDATE generation_submissions SET phase='unknown',request_id=NULL,result_meta=NULL,accepted_at=NULL WHERE stage='scene'",
    "UPDATE generation_submissions SET phase='inflight',claim_token='earlier-token' WHERE stage='video'",
    "UPDATE generation_submissions SET phase='unknown',claim_token='earlier-token' WHERE stage='video'",
    "UPDATE generation_submissions SET phase='accepted',claim_token='earlier-token',request_id='known-video',result_meta='{}',accepted_at='accepted' WHERE stage='video'",
    "UPDATE generation_submissions SET retired_at='retired',endpoint=NULL,raw_body=NULL,continuation_body=NULL,result_meta=NULL WHERE stage='video'",
    "UPDATE generation_scene_files SET phase='invalid'", "UPDATE generation_scene_files SET video_plan_id=NULL"])
    it(`原生完整资格当前失效零写:${sql}`, async () => {
      const f = await fixture(backend)
      try { await f.h.database.execute(sql); const before = await f.snapshot(); expect(await f.store.startPrepared(f.command)).toEqual({ kind: 'ineligible' }); expect(await f.snapshot()).toEqual(before) }
      finally { await f.close() }
    })
  it('实际UPDATE尾约束失败保原driver对象/stack，十九表回滚', async () => {
    const f = await fixture(backend), observer = observeRecoveryDriver(f.h)
    const native: Native = f.h.d1 ? observer.native : { pool: { async connect() {
      const client = await f.h.pool!.connect()
      return new Proxy(client, { get(target, key) {
        if (key === 'query') return async (sql: string, parameters?: unknown[]) => {
          try { return await target.query(sql, parameters) }
          catch (error) { observer.errors.push({ method: 'query', error, stack: error instanceof Error ? error.stack : undefined }); throw error }
        }
        const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value
      } })
    } } }
    try {
      const before = await f.snapshot()
      if (backend === 'd1') await f.h.database.execute("CREATE TRIGGER video_start_probe AFTER UPDATE ON generation_submissions WHEN NEW.stage='video' BEGIN SELECT RAISE(ABORT,'video start tail'); END")
      else {
        await f.h.database.execute("CREATE FUNCTION video_start_probe_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'video start tail'; END $$")
        await f.h.database.execute("CREATE TRIGGER video_start_probe AFTER UPDATE ON generation_submissions FOR EACH ROW WHEN (NEW.stage='video') EXECUTE FUNCTION video_start_probe_fn()")
      }
      const error: unknown = await factory(native).startPrepared(f.command).catch(failure => failure)
      expect(error).toBeInstanceOf(Error); expect(observer.errors[0]?.stack).toBeTruthy()
      expect(error).toBe(observer.errors[0]?.error); expect(error instanceof Error ? error.stack : undefined).toBe(observer.errors[0]?.stack)
      expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
})
for (const sql of ["UPDATE generations SET removed_at='removed-after-read' WHERE id='generation'",
  "UPDATE generation_scene_files SET retired_at='retired',file_name=NULL,media_type=NULL,byte_length=NULL,sha256=NULL,raw_body=NULL,ready_checked_at=NULL"])
  it(`D1真实旧快照之后移除，最终UPDATE不得授第二阶段POST:${sql}`, async () => {
    const f = await fixture('d1'), db = f.h.d1!, prepare = db.prepare.bind(db)
    let entered = false, release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(db, 'prepare').mockImplementation(query => {
      const statement = prepare(query)
      if (query !== "SELECT * FROM generation_submissions WHERE generation_id=? AND stage='video'") return statement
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
    const pending = f.store.startPrepared(f.command), settled = pending.then(value => ({ value }), error => ({ error }))
    try {
      await expect.poll(() => entered, { timeout: 2_000 }).toBe(true)
      await f.h.database.execute(sql); const before = await f.snapshot()
      release(); expect(await pending).toEqual({ kind: 'ineligible' }); expect(await f.snapshot()).toEqual(before)
      expect(await f.h.database.query('SELECT * FROM generation_start_guard')).toEqual([])
    } finally { release(); await settled; vi.restoreAllMocks(); await f.close() }
  })
it('PG实际PID等待owner锁后重核封禁，prepared不变且不得授POST', async () => {
  const f = await fixture('postgres'), holder = await f.h.pool!.connect()
  let connection: PoolClient | undefined, handedOff = false, settled: Promise<unknown> | undefined
  try {
    const before = await f.snapshot()
    connection = await f.h.pool!.connect()
    const pid = (await connection.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
    await holder.query('BEGIN'); await holder.query("SELECT id FROM users WHERE id='owner' FOR UPDATE")
    const pending = factory({ pool: { connect: async () => {
      if (!connection) throw new Error('Missing actual connection'); return connection
    } } }).startPrepared(f.command)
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
