import { describe, expect, it } from 'vitest'
import { createD1VideoSubmissionReceiptStore, createD1SubmissionReceiptStore } from '../../src/server/platform/database/d1-submission-receipt-store'
import { createPostgresVideoSubmissionReceiptStore, createPostgresSubmissionReceiptStore } from '../../src/server/platform/database/postgres-submission-receipt-store'
import { createD1VideoSubmissionUnknownStore } from '../../src/server/platform/database/d1-submission-unknown-store'
import { createPostgresVideoSubmissionUnknownStore } from '../../src/server/platform/database/postgres-submission-unknown-store'
import { createD1AccountDeletionStore } from '../../src/server/platform/database/d1-account-deletion-store'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { ReceiptConflict, type VideoSubmissionReceipt } from '../../src/server/generations/submission-store'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'
import { videoFixture, type VideoNative } from './video-submission-fixture'

const factory = (h: VideoNative) => h.d1 ? createD1VideoSubmissionReceiptStore(h.d1) : createPostgresVideoSubmissionReceiptStore(h.pool!)
const now = '2035-06-01T00:00:07.000Z', later = '2035-06-01T00:00:08.000Z', meta = ' { "stage": "video", "sceneCostCents": 7 }\n'
for (const backend of ['d1','postgres'] as const) describe(`${backend} video收据只记录事实`, () => {
  async function fixture(start = true) {
    const f = await videoFixture(backend)
    try {
      if (start) expect((await f.store.startPrepared(f.command)).kind).toBe('started')
      const receipt: VideoSubmissionReceipt = { generationId: 'generation', stage: 'video', planId: 'video-plan', claimToken: 'video-token',
        requestId: 'known-video', resultMeta: meta, now }
      return { ...f, receipt, facts: factory(f.h) }
    } catch (error) { await f.close(); throw error }
  }
  it('真实start/unknown后收据逐字持久，重放不改首次时间且不触live/三账/Files', async () => {
    for (const unknown of [false,true]) {
      const f = await fixture()
      try {
        if (unknown) {
          const store = f.h.d1 ? createD1VideoSubmissionUnknownStore(f.h.d1) : createPostgresVideoSubmissionUnknownStore(f.h.pool!)
          expect(await store.markUnknown({ generation_id: 'generation', stage: 'video', plan_id: 'video-plan', claim_token: 'video-token', now })).toEqual({ kind: 'marked' })
        }
        const before = await f.snapshot(), calls = f.captured.length
        expect(await f.facts.recordReceipt(f.receipt)).toEqual({ kind: 'recorded' })
        const after = { ...before, generation_submissions: before.generation_submissions.map(row => row.stage === 'video'
          ? { ...row, phase: 'accepted', request_id: 'known-video', result_meta: meta, accepted_at: now, updated_at: now } : row) }
        expect(await f.snapshot()).toEqual(after)
        expect(await f.facts.recordReceipt({ ...f.receipt, now: later })).toEqual({ kind: 'existing' })
        expect(await f.snapshot()).toEqual(after); expect(f.captured).toHaveLength(calls)
        const initial = f.h.d1 ? createD1SubmissionReceiptStore(f.h.d1) : createPostgresSubmissionReceiptStore(f.h.pool!)
        await expect(Reflect.apply(initial.recordReceipt, initial, [f.receipt])).rejects.toThrow('Invalid initial submission receipt')
      } finally { await f.close() }
    }
  })
  it('不同request或逐字metadata明确冲突，原事实与十九表不变', async () => {
    const f = await fixture()
    try {
      await f.facts.recordReceipt(f.receipt); const before = await f.snapshot()
      for (const patch of [{ requestId: 'other-video' }, { resultMeta: meta.trim() }])
        await expect(f.facts.recordReceipt({ ...f.receipt, ...patch })).rejects.toBeInstanceOf(ReceiptConflict)
      expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it('prepared、错误generation/plan/token零写；专用video入口仍拒scene', async () => {
    for (const start of [false,true]) {
      const f = await fixture(start)
      try {
        const before = await f.snapshot()
        for (const patch of start ? [{ generationId: 'missing' }, { planId: 'other' }, { claimToken: 'other' }] : [{}]) {
          expect(await f.facts.recordReceipt({ ...f.receipt, ...patch })).toEqual({ kind: 'not_matched' }); expect(await f.snapshot()).toEqual(before)
        }
        await expect(Reflect.apply(f.facts.recordReceipt, f.facts, [{ ...f.receipt, stage: 'scene' }])).rejects.toThrow('Invalid initial submission receipt')
      } finally { await f.close() }
    }
  })
  for (const terminal of ['failed','removed','deleted'] as const) it(`父${terminal}后晚回执只保事实，不复活或再次退款`, async () => {
    const f = await fixture()
    try {
      if (terminal === 'failed') expect(await f.deps.failure.fail({ generationId: 'generation', expectedRequestId: 'scene-remote', code: 'fixture-fail', message: 'fixture-fail', now })).toBe(true)
      if (terminal === 'removed') await f.h.database.execute("UPDATE generations SET removed_at='removed' WHERE id='generation'")
      if (terminal === 'deleted') {
        const deletion = f.h.d1 ? createD1AccountDeletionStore(f.h.d1) : createPostgresAccountDeletionStore(f.h.pool!)
        await deletion.commit({ expected: await deletion.preflight('owner'), emailHash: 'fixture-owner-hash', now })
      }
      const before = await f.snapshot(), expectedMeta = terminal === 'deleted' ? null : meta
      expect(await f.facts.recordReceipt(f.receipt)).toEqual({ kind: 'recorded' })
      const after = { ...before, generation_submissions: before.generation_submissions.map(row => row.stage === 'video'
        ? { ...row, phase: 'accepted', request_id: 'known-video', result_meta: expectedMeta, accepted_at: now, updated_at: now } : row) }
      expect(await f.snapshot()).toEqual(after)
      expect(await f.facts.recordReceipt({ ...f.receipt, now: later })).toEqual({ kind: 'existing' })
      if (terminal === 'deleted') expect(await f.facts.recordReceipt({ ...f.receipt, resultMeta: 'new sensitive body', now: later })).toEqual({ kind: 'existing' })
      await expect(f.facts.recordReceipt({ ...f.receipt, requestId: 'other' })).rejects.toBeInstanceOf(ReceiptConflict)
      expect(await f.snapshot()).toEqual(after)
    } finally { await f.close() }
  })
  it('实际driver尾失败保原对象/stack，receipt回滚且旧inflight可恢复', async () => {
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
      if (backend === 'd1') await f.h.database.execute("CREATE TRIGGER video_receipt_probe AFTER UPDATE ON generation_submissions BEGIN SELECT RAISE(ABORT,'video receipt tail'); END")
      else {
        await f.h.database.execute("CREATE FUNCTION video_receipt_probe_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'video receipt tail'; END $$")
        await f.h.database.execute("CREATE TRIGGER video_receipt_probe AFTER UPDATE ON generation_submissions FOR EACH ROW EXECUTE FUNCTION video_receipt_probe_fn()")
      }
      const error: unknown = await factory(native).recordReceipt(f.receipt).catch(failure => failure)
      expect(error).toBeInstanceOf(Error); expect(observer.errors[0]?.stack).toBeTruthy(); expect(error).toBe(observer.errors[0]?.error)
      expect(error instanceof Error ? error.stack : undefined).toBe(observer.errors[0]?.stack); expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
})
