import { describe, expect, it } from 'vitest'
import { createD1VideoSubmissionUnknownStore, createD1SubmissionUnknownStore } from '../../src/server/platform/database/d1-submission-unknown-store'
import { createPostgresVideoSubmissionUnknownStore, createPostgresSubmissionUnknownStore } from '../../src/server/platform/database/postgres-submission-unknown-store'
import { createD1AccountDeletionStore } from '../../src/server/platform/database/d1-account-deletion-store'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'
import { videoFixture, type VideoNative } from './video-submission-fixture'
import type { VideoSubmissionClaim } from '../../src/server/generations/submission-store'

const factory = (h: VideoNative) => h.d1 ? createD1VideoSubmissionUnknownStore(h.d1) : createPostgresVideoSubmissionUnknownStore(h.pool!)
const now = '2035-06-01T00:00:06.000Z', later = '2035-06-01T00:00:07.000Z'
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} video unknown持久事实`, () => {
  async function fixture(start = true) {
    const f = await videoFixture(backend)
    try {
      if (start) expect((await f.store.startPrepared(f.command)).kind).toBe('started')
      const command: VideoSubmissionClaim = { generation_id: 'generation', stage: 'video', plan_id: 'video-plan', claim_token: 'video-token', now }
      return { ...f, command, facts: factory(f.h) }
    } catch (error) { await f.close(); throw error }
  }
  it('真实start后unknown只改变本video phase/time，重放不改原token且不得重新启动', async () => {
    const f = await fixture()
    try {
      const before = await f.snapshot(), calls = f.captured.length
      expect(await f.facts.markUnknown(f.command)).toEqual({ kind: 'marked' })
      const after = { ...before, generation_submissions: before.generation_submissions.map(row => row.stage === 'video'
        ? { ...row, phase: 'unknown', updated_at: now } : row) }
      expect(await f.snapshot()).toEqual(after)
      expect(await f.facts.markUnknown({ ...f.command, now: later })).toEqual({ kind: 'existing' })
      expect(await f.store.startPrepared({ ...f.command, remote_status: 'ready', expires_at: f.expiry,
        file_plan_id: 'plan:scene-file', file_id: 'file', auth_identity: f.identity, checked_at: later, now: later })).toEqual({ kind: 'ineligible' })
      expect(await f.snapshot()).toEqual(after); expect(f.captured).toHaveLength(calls)
      const initial = f.h.d1 ? createD1SubmissionUnknownStore(f.h.d1) : createPostgresSubmissionUnknownStore(f.h.pool!)
      await expect(Reflect.apply(initial.markUnknown, initial, [f.command])).rejects.toThrow('Invalid initial submission stage')
    } finally { await f.close() }
  })
  it('prepared及错误plan/token/generation均零写', async () => {
    for (const start of [false,true]) {
      const f = await fixture(start)
      try {
        const before = await f.snapshot()
        for (const patch of start ? [{ plan_id: 'wrong' }, { claim_token: 'wrong' }, { generation_id: 'missing' }] : [{}]) {
          expect(await f.facts.markUnknown({ ...f.command, ...patch })).toEqual({ kind: 'not_matched' })
          expect(await f.snapshot()).toEqual(before)
        }
      } finally { await f.close() }
    }
  })
  it('已持久accepted的晚错误不降级；这里只用SQL构造收据事实，不冒称video receipt执行器已验证', async () => {
    const f = await fixture()
    try {
      await f.h.database.execute("UPDATE generation_submissions SET phase='accepted',request_id='known-video',result_meta='{\"stage\":\"video\"}',accepted_at='accepted' WHERE stage='video'")
      const before = await f.snapshot()
      expect(await f.facts.markUnknown(f.command)).toEqual({ kind: 'not_matched' }); expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it('实际注销后只标墓碑unknown，保成本/原token/敏感NULL，不新建generation或退款', async () => {
    const f = await fixture()
    try {
      const deletion = f.h.d1 ? createD1AccountDeletionStore(f.h.d1) : createPostgresAccountDeletionStore(f.h.pool!)
      await deletion.commit({ expected: await deletion.preflight('owner'), emailHash: 'owner-fixture-hash', now })
      const before = await f.snapshot()
      expect(await f.facts.markUnknown({ ...f.command, now: later })).toEqual({ kind: 'marked' })
      expect(await f.snapshot()).toEqual({ ...before, generation_submissions: before.generation_submissions.map(row => row.stage === 'video'
        ? { ...row, phase: 'unknown', updated_at: later } : row) })
      expect((await f.store.readVideo('generation'))).toMatchObject({ scene_cost_cents: 7, raw_body: null, result_meta: null, retired_at: now })
      expect(await f.h.database.query("SELECT id FROM generations WHERE id='generation'")).toEqual([])
    } finally { await f.close() }
  })
  it('真实尾driver异常原对象与stack不包装，十九表回滚', async () => {
    const f = await fixture(), observer = observeRecoveryDriver(f.h)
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
      if (backend === 'd1') await f.h.database.execute("CREATE TRIGGER video_unknown_probe AFTER UPDATE ON generation_submissions BEGIN SELECT RAISE(ABORT,'video unknown tail'); END")
      else {
        await f.h.database.execute("CREATE FUNCTION video_unknown_probe_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'video unknown tail'; END $$")
        await f.h.database.execute("CREATE TRIGGER video_unknown_probe AFTER UPDATE ON generation_submissions FOR EACH ROW EXECUTE FUNCTION video_unknown_probe_fn()")
      }
      const error: unknown = await factory(native).markUnknown(f.command).catch(failure => failure)
      expect(error).toBeInstanceOf(Error); expect(observer.errors[0]?.stack).toBeTruthy(); expect(error).toBe(observer.errors[0]?.error)
      expect(error instanceof Error ? error.stack : undefined).toBe(observer.errors[0]?.stack); expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
})
