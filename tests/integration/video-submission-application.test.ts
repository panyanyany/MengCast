import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { createD1VideoSubmissionApplicationStore } from '../../src/server/platform/database/d1-video-submission-application-store'
import { createPostgresVideoSubmissionApplicationStore } from '../../src/server/platform/database/postgres-video-submission-application-store'
import { createD1VideoSubmissionReceiptStore } from '../../src/server/platform/database/d1-submission-receipt-store'
import { createPostgresVideoSubmissionReceiptStore } from '../../src/server/platform/database/postgres-submission-receipt-store'
import { createD1AccountDeletionStore } from '../../src/server/platform/database/d1-account-deletion-store'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'
import { videoFixture, type VideoNative } from './video-submission-fixture'

const factory = (h: VideoNative) => h.d1 ? createD1VideoSubmissionApplicationStore(h.d1) : createPostgresVideoSubmissionApplicationStore(h.pool!)
const acceptedAt = '2035-06-01T00:00:07.000Z', now = '2035-06-01T00:00:08.000Z', meta = '{"stage":"video","sceneCostCents":7}'
/** 真实prepare/start/receipt后才测apply，不把裸SQL accepted当执行链。 */
async function fixture(backend: 'd1' | 'postgres', requestId = 'known-video') {
  const f = await videoFixture(backend)
  try {
    expect((await f.store.startPrepared(f.command)).kind).toBe('started')
    const receipt = f.h.d1 ? createD1VideoSubmissionReceiptStore(f.h.d1) : createPostgresVideoSubmissionReceiptStore(f.h.pool!)
    expect(await receipt.recordReceipt({ generationId: 'generation', stage: 'video', planId: 'video-plan', claimToken: 'video-token',
      requestId, resultMeta: meta, now: acceptedAt })).toEqual({ kind: 'recorded' })
    return { ...f, application: factory(f.h), command: { generationId: 'generation', planId: 'video-plan', claimToken: 'video-token', now } }
  } catch (error) { await f.close(); throw error }
}
for (const backend of ['d1','postgres'] as const) describe(`${backend} video收据应用专用scene CAS`, () => {
  it('并发仅一次scene→video，重复不改首次时间/十九表；不发任何HTTP', async () => {
    const f = await fixture(backend)
    try {
      const before = await f.snapshot(), calls = f.captured.length
      const outcomes = await Promise.all([f.application.applyAccepted(f.command), f.application.applyAccepted(f.command)])
      expect(outcomes.map(result => result.kind).sort()).toEqual(['applied','existing'])
      const after = { ...before, generations: before.generations.map(row => row.id === 'generation'
        ? { ...row, provider_request_id: 'known-video', provider_meta: meta, started_at: acceptedAt, updated_at: now } : row) }
      expect(await f.snapshot()).toEqual(after)
      expect(await f.application.applyAccepted({ ...f.command, now: '2035-06-01T00:00:09.000Z' })).toEqual({ kind: 'existing' })
      expect(await f.snapshot()).toEqual(after); expect(f.captured).toHaveLength(calls)
    } finally { await f.close() }
  })
  it('错误generation/plan/token不可借另一份accepted事实写回', async () => {
    const f = await fixture(backend)
    try {
      const before = await f.snapshot()
      for (const patch of [{ generationId: 'missing' }, { planId: 'other' }, { claimToken: 'other' }])
        expect(await f.application.applyAccepted({ ...f.command, ...patch })).toEqual({ kind: 'not_matched' })
      expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it('Files自然到期后仍能应用已经持久的paid receipt，不重新POST/猜期限', async () => {
    const f = await fixture(backend)
    try {
      const before = await f.snapshot(), later = '2035-06-01T00:11:00.000Z', calls = f.captured.length
      expect(await f.application.applyAccepted({ ...f.command, now: later })).toEqual({ kind: 'applied' })
      expect(await f.snapshot()).toEqual({ ...before, generations: before.generations.map(row => row.id === 'generation'
        ? { ...row, provider_request_id: 'known-video', provider_meta: meta, started_at: acceptedAt, updated_at: later } : row) })
      expect(f.captured).toHaveLength(calls)
    } finally { await f.close() }
  })
  it('未知身份/时间不复活任务，scene和video request碰撞也不误当existing', async () => {
    const f = await fixture(backend, 'scene-remote')
    try {
      const before = await f.snapshot()
      expect(await f.application.applyAccepted(f.command)).toEqual({ kind: 'not_matched' })
      await expect(f.application.applyAccepted({ ...f.command, now: 'bad' })).rejects.toThrow('Invalid video submission application')
      expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  for (const sql of ["UPDATE users SET status='banned' WHERE id='owner'", "UPDATE uploads SET write_state='pending' WHERE user_id='owner'",
    "UPDATE uploads SET expired_at='expired' WHERE user_id='owner'", "UPDATE generations SET provider_request_id=NULL WHERE id='generation'",
    "UPDATE generations SET provider_request_id='other' WHERE id='generation'", "UPDATE generations SET provider_meta='{}' WHERE id='generation'",
    "UPDATE generations SET started_at='other' WHERE id='generation'", "UPDATE generations SET removed_at='removed' WHERE id='generation'",
    "UPDATE generations SET refunded=1 WHERE id='generation'", "UPDATE generations SET status='failed' WHERE id='generation'",
    "UPDATE generations SET expired_at='expired' WHERE id='generation'",
    "UPDATE generation_submissions SET phase='unknown',request_id=NULL,result_meta=NULL,accepted_at=NULL WHERE stage='scene'",
    "UPDATE generation_submissions SET phase='unknown',request_id=NULL,result_meta=NULL,accepted_at=NULL WHERE stage='video'",
    "UPDATE generation_submissions SET retired_at='retired',endpoint=NULL,raw_body=NULL,continuation_body=NULL,result_meta=NULL WHERE stage='video'",
    "UPDATE generation_submissions SET scene_cost_cents=NULL WHERE stage='video'", "UPDATE generation_scene_files SET phase='invalid'",
    "UPDATE generation_scene_files SET video_plan_id=NULL", "UPDATE generation_scene_files SET auth_identity='other'"])
    it(`当前资格失效零写:${sql}`, async () => {
      const f = await fixture(backend)
      try { await f.h.database.execute(sql); const before = await f.snapshot(); expect(await f.application.applyAccepted(f.command)).toEqual({ kind: 'not_matched' }); expect(await f.snapshot()).toEqual(before) }
      finally { await f.close() }
    })
  it('真实注销后accepted只是事实墓碑，不创建来源或live任务', async () => {
    const f = await fixture(backend)
    try {
      const deletion = f.h.d1 ? createD1AccountDeletionStore(f.h.d1) : createPostgresAccountDeletionStore(f.h.pool!)
      await deletion.commit({ expected: await deletion.preflight('owner'), emailHash: 'fixture-owner-hash', now })
      const before = await f.snapshot()
      expect(await f.application.applyAccepted(f.command)).toEqual({ kind: 'not_matched' }); expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it('真实generation UPDATE尾错误保原driver对象/stack，十九表全退', async () => {
    const f = await fixture(backend), observer = observeRecoveryDriver(f.h)
    const native: VideoNative = f.h.d1 ? observer.native : { pool: { async connect() {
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
      if (backend === 'd1') await f.h.database.execute("CREATE TRIGGER video_apply_probe AFTER UPDATE ON generations BEGIN SELECT RAISE(ABORT,'video apply tail'); END")
      else {
        await f.h.database.execute("CREATE FUNCTION video_apply_probe_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'video apply tail'; END $$")
        await f.h.database.execute("CREATE TRIGGER video_apply_probe AFTER UPDATE ON generations FOR EACH ROW EXECUTE FUNCTION video_apply_probe_fn()")
      }
      const error: unknown = await factory(native).applyAccepted(f.command).catch(failure => failure)
      expect(error).toBeInstanceOf(Error); expect(observer.errors[0]?.stack).toBeTruthy(); expect(error).toBe(observer.errors[0]?.error)
      expect(error instanceof Error ? error.stack : undefined).toBe(observer.errors[0]?.stack); expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
})
it('PG实际PID在owner锁后重核封禁，accepted事实不取得live写权限', async () => {
  const f = await fixture('postgres'), holder = await f.h.pool!.connect()
  let connection: PoolClient | undefined, handedOff = false, settled: Promise<unknown> | undefined
  try {
    const before = await f.snapshot()
    connection = await f.h.pool!.connect()
    const pid = (await connection.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
    await holder.query('BEGIN'); await holder.query("SELECT id FROM users WHERE id='owner' FOR UPDATE")
    const pending = factory({ pool: { connect: async () => {
      if (!connection) throw new Error('Missing actual connection'); return connection
    } } }).applyAccepted(f.command)
    handedOff = true; settled = pending.then(value => ({ value }), error => ({ error }))
    await expect.poll(async () => (await f.h.pool!.query<{ waiting: number }>(
      "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock'", [pid])).rows[0]!.waiting,
    { timeout: 5_000 }).toBe(1)
    await holder.query("UPDATE users SET status='banned' WHERE id='owner'"); await holder.query('COMMIT')
    expect(await pending).toEqual({ kind: 'not_matched' })
    expect(await f.snapshot()).toEqual({ ...before, users: before.users.map(row => row.id === 'owner' ? { ...row, status: 'banned' } : row) })
  } finally {
    try { await holder.query('ROLLBACK') }
    finally { holder.release(); if (!handedOff) connection?.release(); await settled; await f.close() }
  }
})
