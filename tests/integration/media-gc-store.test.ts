import { describe, expect, it } from 'vitest'
import { createD1MediaCleanupReportStore } from '../../src/server/platform/database/d1-media-cleanup-report-store'
import { createPostgresMediaCleanupReportStore } from '../../src/server/platform/database/postgres-media-cleanup-report-store'
import { createD1MediaCleanupCaptureStore } from '../../src/server/platform/database/d1-media-cleanup-capture-store'
import { createPostgresMediaCleanupCaptureStore } from '../../src/server/platform/database/postgres-media-cleanup-capture-store'
import { createD1MediaGcStore } from '../../src/server/platform/database/d1-media-gc-store'
import { createPostgresMediaGcStore } from '../../src/server/platform/database/postgres-media-gc-store'
import { setupMediaRetentionFixture } from './media-retention-fixture'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'

const factory = (h: Parameters<typeof observeRecoveryDriver>[0]) => h.d1
  ? createD1MediaGcStore(h.d1) : createPostgresMediaGcStore(h.pool!)
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}GC权威保护`, () => {
  it('原生上传预约/激活、完成与分享writer前后持续保护且GC查询零写', async () => {
    const f = await setupMediaRetentionFixture(backend, 'queued'), store = factory(f.h)
    try {
      expect(await store.isProtected(f.keys.pending)).toBe(true)
      expect(await f.native.upload.activate({ id: f.ids.pending, userId: f.ids.owner })).toBe('ready')
      expect(await store.isProtected(f.keys.pending)).toBe(true)
      expect(await store.isProtected(f.keys.output)).toBe(true)
      expect(await store.isProtected(f.keys.poster)).toBe(true)
      const before = await f.snapshot()
      for (const key of [f.keys.upload, f.keys.otherUpload, f.keys.output, f.keys.poster]) expect(await store.isProtected(key)).toBe(true)
      for (const key of [f.keys.expired, f.keys.backup, '', 'orphan', "outputs/坏'😀"]) expect(await store.isProtected(key)).toBe(false)
      expect(await f.snapshot()).toEqual(before)
      await f.h.database.execute("UPDATE generations SET status='processing' WHERE id='source'")
      expect(await store.isProtected(f.keys.output)).toBe(true)
      expect(await f.native.completion.complete({ generationId: f.ids.generation, userId: f.ids.owner,
        outputKey: f.keys.output, costCents: 1, now: f.now })).toBe(true)
      expect(await store.isProtected(f.keys.output)).toBe(true)
      expect(await store.isProtected(f.keys.poster)).toBe(true)
      const share = { generationId: f.ids.generation, userId: f.ids.owner, shareId: 'gc-share', posterKey: f.keys.poster, now: f.now }
      expect(await f.native.access.saveShare(share)).toBe(true)
      await f.native.access.revokeShare(share)
      expect(await store.isProtected(f.keys.poster)).toBe(true)
      expect(await f.native.access.saveShare(share)).toBe(true)
    } finally { await f.h.close() }
  })
  it('NULL尾页也推进revision，双观察CAS仅一赢家且防游标ABA', async () => {
    const f = await setupMediaRetentionFixture(backend), store = factory(f.h)
    try {
      const before = await f.snapshot()
      const first = await store.read('uploads/')
      expect(first).toEqual({ prefix: 'uploads/', cursor: null, revision: 0 })
      const results = await Promise.all(['cursor', 'other'].map(nextCursor => factory(f.h).advance({ prefix: 'uploads/', revision: 0, nextCursor })))
      expect(results.filter(Boolean)).toHaveLength(1)
      expect(await store.advance({ prefix: 'uploads/', revision: 1, nextCursor: null })).toEqual({ prefix: 'uploads/', cursor: null, revision: 2 })
      expect(await store.advance({ prefix: 'uploads/', revision: 0, nextCursor: 'stale' })).toBeNull()
      expect(await store.advance({ prefix: 'uploads/', revision: 2, nextCursor: null })).toEqual({ prefix: 'uploads/', cursor: null, revision: 3 })
      expect(await f.snapshot()).toEqual({ ...before, media_gc_state: before.media_gc_state.map(row => row.prefix === 'uploads/' ? { ...row, revision: 3 } : row) })
    } finally { await f.h.close() }
  })
  it('当前特殊/空指针、有效状态、expired活跃原图与未完成目标精确保护', async () => {
    const f = await setupMediaRetentionFixture(backend), store = factory(f.h)
    try {
      const p = f.h.d1 ? '?' : '$1', key = "outputs/旧'😀%_"
      await f.h.database.execute(`UPDATE generations SET output_r2_key=${p},share_poster_key='' WHERE id='source'`, [key])
      expect(await store.isProtected(key)).toBe(true); expect(await store.isProtected('')).toBe(true)
      expect(await store.isProtected(key+'x')).toBe(false)
      await f.h.database.execute("UPDATE uploads SET expired_at='expired' WHERE id='upload'")
      expect(await store.isProtected(f.keys.upload)).toBe(false)
      await f.h.database.execute("UPDATE generations SET status='processing' WHERE id='source'")
      expect(await store.isProtected(f.keys.upload)).toBe(true)
      await f.h.database.execute("UPDATE generations SET removed_at='removed' WHERE id='source'")
      expect(await store.isProtected(key)).toBe(false); expect(await store.isProtected(f.keys.poster)).toBe(false)
      await f.h.database.execute("UPDATE generations SET status='failed',removed_at=NULL,output_r2_key=NULL,share_poster_key=NULL WHERE id='source'")
      expect(await store.isProtected('')).toBe(false); expect(await store.isProtected(f.keys.poster)).toBe(false)
      await f.h.database.execute("UPDATE generations SET status='succeeded' WHERE id='source'")
      expect(await store.isProtected(f.keys.poster)).toBe(false)
      await f.h.database.execute("UPDATE generations SET output_r2_key='' WHERE id='source'")
      expect(await store.isProtected(f.keys.poster)).toBe(false)
      expect(await store.isProtected('')).toBe(true)
      await f.h.database.execute("UPDATE generations SET output_r2_key='legacy',expired_at='expired' WHERE id='source'")
      expect(await store.isProtected('legacy')).toBe(false)
      expect(await store.isProtected(f.keys.output)).toBe(false)
      await f.h.database.execute("INSERT INTO media_cleanup_operations(id,kind,status,created_at) VALUES('target-op','retention_output','prepared','now')")
      await f.h.database.execute("INSERT INTO media_cleanup_targets(operation_id,kind,target_id,user_id,r2_key,poster_key) VALUES('target-op','generation','gone','owner','target-video','target-poster')")
      await f.h.database.execute("INSERT INTO media_cleanup_targets(operation_id,kind,target_id,user_id,r2_key,poster_key) VALUES('target-op','upload','empty-key','owner','',NULL)")
      for (const state of ['reserved', 'prepared', 'completed']) {
        await f.h.database.execute(`UPDATE media_cleanup_operations SET status=${p} WHERE id='target-op'`, [state])
        for (const target of ['target-video', 'target-poster', '']) expect(await store.isProtected(target)).toBe(state !== 'completed')
      }
    } finally { await f.h.close() }
  })
  it('真实reserve来源删光至capture补target期间持续保护，完成后不永保', async () => {
    const f = await setupMediaRetentionFixture(backend), store = factory(f.h)
    try {
      await f.h.database.execute("INSERT INTO takedown_requests(id,reporter_name,reporter_email,content_ref,generation_id,reason,due_at,created_at) VALUES('gc-report','reporter','r@example.com','source','source','other','later','now')")
      const reports = f.h.d1 ? createD1MediaCleanupReportStore(f.h.d1) : createPostgresMediaCleanupReportStore(f.h.pool!)
      const result = await reports.reserveReport({ reportId: 'gc-report', action: 'remove', generationId: 'source', adminId: 'admin', note: null, now: f.now })
      expect(result.kind).toBe('reserved')
      expect(await store.isProtected(f.keys.upload)).toBe(true)
      await f.h.database.execute("DELETE FROM generations WHERE id='source'")
      await f.h.database.execute("DELETE FROM uploads WHERE id='upload'")
      expect(await store.isProtected(f.keys.upload)).toBe(true)
      const capture = f.h.d1 ? createD1MediaCleanupCaptureStore(f.h.d1) : createPostgresMediaCleanupCaptureStore(f.h.pool!)
      const plan = await capture.captureReport({ operationId: 'report:gc-report', sha256: null, now: f.now })
      expect(plan.targets.some(target => target.kind === 'upload' && target.r2_key === f.keys.upload)).toBe(true)
      expect(await store.isProtected(f.keys.upload)).toBe(true)
      await f.h.database.execute("UPDATE media_cleanup_operations SET status='completed' WHERE id='report:gc-report'")
      expect(await store.isProtected(f.keys.upload)).toBe(false)
    } finally { await f.h.close() }
  })
  it('缺失状态与非法prefix明确拒绝；真实尾CHECK原异常及十七表回滚', async () => {
    const f = await setupMediaRetentionFixture(backend), observer = observeRecoveryDriver(f.h), store = factory(observer.native)
    try {
      expect(Object.keys(await recoveryStoreSnapshot(f.h))).toHaveLength(17)
      for (const prefix of ['templates/', '', "uploads/'"]) {
        await expect(Reflect.apply(store.read, store, [prefix])).rejects.toThrow('Invalid media GC prefix')
        await expect(Reflect.apply(store.advance, store, [{ prefix, revision: 0, nextCursor: null }])).rejects.toThrow('Invalid media GC prefix')
      }
      await f.h.database.execute('CREATE TABLE gc_guard(ok INTEGER CONSTRAINT gc_tail_guard CHECK(ok=1))')
      if (f.h.d1) await f.h.database.execute('CREATE TRIGGER gc_guard AFTER UPDATE ON media_gc_state BEGIN INSERT INTO gc_guard VALUES(0); END')
      else {
        await f.h.database.execute('CREATE FUNCTION gc_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO gc_guard VALUES(0); RETURN NEW; END $$')
        await f.h.database.execute('CREATE TRIGGER gc_guard AFTER UPDATE ON media_gc_state FOR EACH ROW EXECUTE FUNCTION gc_guard()')
      }
      const before = await f.snapshot()
      const failure = await store.advance({ prefix: 'uploads/', revision: 0, nextCursor: 'bad' }).catch(error => error)
      expect(failure).toBe(observer.errors[0]!.error); expect(failure.stack).toBe(observer.errors[0]!.stack)
      expect(String(failure)).toContain('gc_tail_guard'); expect(await f.snapshot()).toEqual(before)
      await f.h.database.execute(`DROP TRIGGER gc_guard${f.h.d1 ? '' : ' ON media_gc_state'}`)
      await f.h.database.execute("DELETE FROM media_gc_state WHERE prefix='uploads/'")
      await expect(store.read('uploads/')).rejects.toThrow('Missing media GC state')
      await expect(store.advance({ prefix: 'uploads/', revision: 0, nextCursor: null })).rejects.toThrow('Missing media GC state')
      await f.h.database.execute('DROP TABLE media_gc_state')
      await expect(store.read('outputs/')).rejects.toBeInstanceOf(Error)
      await f.h.database.execute('DROP TABLE media_cleanup_targets')
      const unknown = await store.isProtected('orphan').catch(error => error)
      expect(unknown).toBe(observer.errors.at(-1)!.error); expect(unknown.stack).toBe(observer.errors.at(-1)!.stack)
    } finally { await f.h.close() }
  })

})
