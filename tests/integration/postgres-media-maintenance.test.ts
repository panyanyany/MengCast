import { expect, it, vi } from 'vitest'
import { S3ServiceException } from '@aws-sdk/client-s3'
import { createPostgresMediaMaintenance } from '../../src/server/platform/postgres-media-maintenance'
import { createPostgresMediaCleanupCaptureStore } from '../../src/server/platform/database/postgres-media-cleanup-capture-store'
import { createPostgresMediaCleanupQueryStore } from '../../src/server/platform/database/media-cleanup-query-store'
import { mediaRetentionInput } from '../../src/server/retention'
import { createAccountS3Fixture } from './native-account-s3-fixture'
import { setupMediaRetentionFixture } from './media-retention-fixture'
import { expectedRetentionClaim, withRetentionClaim } from './media-retention-race-support'
import { expectedRetentionOutputPlan, withRetentionOutputClaim } from './media-retention-output-fixture'
import { setupMediaRetentionOutputInheritanceFixture, expectedRetentionOutputInheritedTargets } from './media-retention-output-inheritance-fixture'

type Snapshot = Record<string, Record<string, unknown>[]>
/** 全表比较只归一返回顺序，不从actual反填目标、状态或账务期望。 */
function ordered(state: Snapshot) {
  return Object.fromEntries(Object.entries(state).map(([table, rows]) => [table,
    [...rows].sort((a,b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))]))
}
/** 共用实际PG领域种子；所有对象PUT/list/delete均为真实SDK签名HTTP。 */
async function withSdk<T extends Awaited<ReturnType<typeof setupMediaRetentionFixture>>>(load: () => Promise<T>) {
  const f = await load()
  let s3: Awaited<ReturnType<typeof createAccountS3Fixture>> | undefined
  try {
    s3 = await createAccountS3Fixture()
    for (const key of Object.values(f.keys)) await s3.storage.put(key, new Response('abc').body!, 'application/octet-stream')
    s3.requests.length = 0
    const storage = s3, errors: unknown[] = []
    const objects = { ...storage.storage, async delete(key: string) {
      try { await storage.storage.delete(key) } catch (error) { errors.push(error); throw error }
    } }
    return { ...f, s3: storage, errors, objects,
      create: () => createPostgresMediaMaintenance(f.h.pool!, objects),
      async full(): Promise<Snapshot> { return { ...await f.snapshot(), generation_submissions:
        await f.h.database.query('SELECT * FROM generation_submissions ORDER BY generation_id,stage'),
        generation_scene_files: await f.h.database.query('SELECT * FROM generation_scene_files ORDER BY generation_id') } },
      async close() { try { await storage.close() } finally { await f.h.close() } } }
  } catch (error) {
    try { try { await s3?.close() } finally { await f.h.close() } }
    catch (cleanupError) { throw new AggregateError([error,cleanupError], 'Media fixture cleanup failed', { cause: cleanupError }) }
    throw error
  }
}
it('PG实际SDK双清理保持当前阈值/用户范围/完整19表，completed责任不永久保护晚PUT', async () => {
  const f = await withSdk(() => setupMediaRetentionFixture('postgres'))
  try {
    const now = Date.parse(f.now), before = await f.full()
    expect(Object.keys(before)).toHaveLength(19)
    expect(mediaRetentionInput(now)).toEqual({ now: f.now, uploadBefore: f.uploadBefore, outputBefore: f.outputBefore })
    expect(await f.create().sweepMedia({ now, userId: 'other' })).toEqual({ uploads: 0, outputs: 0 })
    expect(await f.full()).toEqual(before); expect(f.s3.requests).toEqual([])
    expect(await f.create().sweepMedia({ now, userId: 'owner' })).toEqual({ uploads: 2, outputs: 1 })
    const upload = expectedRetentionClaim({ id: 'upload', userId: 'owner', key: f.keys.upload, hash: null }, f.now)
    const pending = expectedRetentionClaim({ id: 'pending', userId: 'owner', key: f.keys.pending, hash: 'pending-hash' }, f.now)
    const output = expectedRetentionOutputPlan({ id: 'source', userId: 'owner', uploadId: 'upload',
      outputKey: f.keys.output, posterKey: f.keys.poster, hash: null }, f.now)
    const claimed = withRetentionOutputClaim(withRetentionClaim(withRetentionClaim(before, upload), pending), output)
    const expected: Snapshot = { ...claimed, media_cleanup_operations: claimed.media_cleanup_operations.map(row => ({ ...row,
      status: 'completed', completed_at: f.now, last_attempt_at: f.now })),
      generations: claimed.generations.map(row => row.id === 'source' ? { ...row, output_r2_key: null, share_poster_key: null, updated_at: f.now } : row) }
    expect(ordered(await f.full())).toEqual(ordered(expected))
    const removed = [f.keys.upload, f.keys.pending, f.keys.output, f.keys.poster]
    expect(new Set(f.s3.requests.filter(r => r.method === 'DELETE').map(r => r.key))).toEqual(new Set(removed))
    expect(new Set(f.s3.objects.keys())).toEqual(new Set(Object.values(f.keys).filter(k => !removed.includes(k))))
    const requests = f.s3.requests.length
    expect(await f.create().sweepMedia({ now, userId: 'owner' })).toEqual({ uploads: 0, outputs: 0 })
    expect(f.s3.requests).toHaveLength(requests); expect(ordered(await f.full())).toEqual(ordered(expected))
    for (const key of removed) await f.objects.put(key, new Response('late').body!, 'application/octet-stream')
    await f.create().collectGarbage()
    expect(new Set(f.s3.objects.keys())).toEqual(new Set([f.keys.boundary, f.keys.recent, f.keys.otherUpload, f.keys.backup]))
    expect(ordered(await f.full())).toEqual(ordered({ ...expected,
      media_gc_state: expected.media_gc_state.map(row => ({ ...row, cursor: null, revision: Number(row.revision) + 1 })) }))
    expect(f.s3.requests.every(r => r.signed)).toBe(true)
  } finally { await f.close() }
})
for (const fail of [false,true]) it(`SDK分页90/cursor与双前缀${fail ? '原错不推进后新实例恢复' : '正常循环'}，保护当前引用/模板备份`, async () => {
  const f = await withSdk(() => setupMediaRetentionFixture('postgres'))
  try {
    const orphans = Array.from({ length: 91 }, (_, i) => `uploads/000-orphan-${String(i).padStart(3,'0')}`)
    for (const key of [...orphans, 'outputs/000-orphan', 'templates/keep']) await f.objects.put(key, new Response('abc').body!, 'application/octet-stream')
    f.s3.requests.length = 0
    const before = await f.full(), states = before.media_gc_state
    if (fail) {
      f.s3.failDeletes(true); let error: unknown
      try { await f.create().collectGarbage() } catch (failure) { error = failure }
      expect(error).toBeInstanceOf(AggregateError); expect(error instanceof AggregateError ? error.errors : []).toEqual(f.errors)
      expect(f.errors).toHaveLength(2)
      for (const failure of f.errors) { expect(failure).toBeInstanceOf(S3ServiceException); expect(failure instanceof Error ? failure.stack : undefined).toBeTruthy() }
      expect(await f.full()).toEqual(before)
      expect(f.s3.requests.filter(r => r.prefix).map(r => r.prefix)).toEqual(['uploads/', 'outputs/'])
      f.s3.failDeletes(false); f.s3.requests.length = 0
    }
    await f.create().collectGarbage()
    const cursor = 'after:uploads/000-orphan-089'
    expect(f.s3.requests.filter(r => r.prefix).map(r => ({ prefix: r.prefix, limit: r.limit, cursor: r.cursor })))
      .toEqual([{ prefix: 'uploads/', limit: 90, cursor: undefined }, { prefix: 'outputs/', limit: 90, cursor: undefined }])
    const first = { ...before, media_gc_state: states.map(row => ({ ...row, revision: Number(row.revision) + 1,
      cursor: row.prefix === 'uploads/' ? cursor : null })) }
    expect(await f.full()).toEqual(first)
    expect(f.s3.objects.has(orphans[90]!)).toBe(true)
    f.s3.requests.length = 0; await f.create().collectGarbage()
    expect(f.s3.requests.find(r => r.prefix === 'uploads/')).toMatchObject({ cursor, limit: 90 })
    expect(await f.full()).toEqual({ ...before, media_gc_state: states.map(row => ({ ...row, cursor: null, revision: Number(row.revision) + 2 })) })
    expect(new Set(f.s3.objects.keys())).toEqual(new Set([...Object.values(f.keys).filter(k => k !== f.keys.expired), 'templates/keep']))
  } finally { await f.close() }
})
it('实际output→B继承保持双键；SDK失败后公平冷却/范围恢复，B责任不误当retention完成', async () => {
  const f = await withSdk(() => setupMediaRetentionOutputInheritanceFixture('postgres'))
  const logged = vi.spyOn(console,'error').mockImplementation(() => {})
  try {
    await f.h.database.execute("UPDATE generations SET output_r2_key=NULL,share_poster_key=NULL WHERE id='source'")
    const capture = createPostgresMediaCleanupCaptureStore(f.h.pool!)
    expect((await capture.captureReport(f.captureCommand)).kind).toBe('prepared')
    const query = createPostgresMediaCleanupQueryStore(f.h.pool!)
    const targets = expectedRetentionOutputInheritedTargets().map(row => row.kind === 'generation' ? { ...row, notify_owner: 0 } : row)
    expect(await query.listTargets(f.operation.id)).toEqual(targets)
    f.s3.failDeletes(true); let error: unknown
    try { await f.create().sweepMedia({ now: Date.parse(f.captureNow), userId: 'owner' }) } catch (failure) { error = failure }
    expect(error).toBeInstanceOf(AggregateError); expect(error instanceof AggregateError ? error.errors : []).toEqual(f.errors)
    expect(f.errors).toHaveLength(4)
    const failed = await f.full()
    expect(failed.media_cleanup_operations.filter(row => row.kind !== 'takedown')).toHaveLength(4)
    expect(failed.media_cleanup_operations.every(row => row.status === 'prepared')).toBe(true)
    f.s3.failDeletes(false); const requests = f.s3.requests.length
    expect(await f.create().sweepMedia({ now: Date.parse(f.captureNow), userId: 'owner' })).toEqual({ uploads: 0, outputs: 0 })
    expect(await f.create().sweepMedia({ now: Date.parse(f.captureNow) + 300_000, userId: 'other' })).toEqual({ uploads: 0, outputs: 0 })
    expect(await f.full()).toEqual(failed); expect(f.s3.requests).toHaveLength(requests)
    const later = new Date(Date.parse(f.captureNow) + 300_000).toISOString()
    expect(await f.create().sweepMedia({ now: Date.parse(later), userId: 'owner' })).toEqual({ uploads: 3, outputs: 1 })
    const expected: Snapshot = { ...failed, media_cleanup_operations: failed.media_cleanup_operations.map(row => row.kind === 'takedown' ? row
      : { ...row, status: 'completed', completed_at: later, last_attempt_at: later }),
      generations: failed.generations.map(row => row.id === 'source' ? { ...row, updated_at: later } : row) }
    expect(ordered(await f.full())).toEqual(ordered(expected))
    expect(await query.listTargets(f.operation.id)).toEqual(targets)
    expect(new Set(f.s3.objects.keys())).toEqual(new Set([f.keys.upload, f.keys.expired, f.keys.otherUpload, f.keys.backup]))
    await f.objects.put(f.keys.output, new Response('late').body!, 'video/mp4')
    await f.create().collectGarbage()
    expect(f.s3.objects.has(f.keys.output)).toBe(true)
    expect(f.s3.objects.has(f.keys.upload)).toBe(true)
  } finally { logged.mockRestore(); await f.close() }
})
