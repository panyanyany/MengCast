import { describe, expect, it } from 'vitest'
import type { MediaCleanupCaptureStore, MediaCleanupTargetRow } from '../../src/server/media-cleanup-store'
import type { BusinessBackend } from './business-harness'
import { setupMediaRetentionInheritanceFixture, expectedRetentionInheritedTargets } from './media-retention-inheritance-fixture'
import { assertRetentionRaceSnapshot, expectedRetentionClaim, withRetentionClaim,
  type RetentionRaceSnapshot } from './media-retention-race-support'

type Fixture = Awaited<ReturnType<typeof setupMediaRetentionInheritanceFixture>>
export type RetentionInheritanceNative = Pick<Fixture['h'], 'd1' | 'pool'>
export type RetentionInheritanceFactory = (native: RetentionInheritanceNative) => MediaCleanupCaptureStore
const old = '2035-01-01T00:00:00.000Z'

/** 全部允许变化只来自预先已知的B命令和目标，donor/旧expired/报告及财务保持。 */
export function expectedRetentionCapture(f: Fixture, before: RetentionRaceSnapshot,
  targets: MediaCleanupTargetRow[]): RetentionRaceSnapshot {
  const operation = { ...f.operation, status: 'prepared', prepared_at: f.captureNow }
  return {
    ...before,
    media_cleanup_operations: before.media_cleanup_operations.map(row => row.id === operation.id ? operation : row),
    media_cleanup_targets: [...before.media_cleanup_targets, ...targets.map(row => ({ ...row }))],
    generations: before.generations.map(row => row.id === f.ids.generation
      ? { ...row, removed_at: f.captureNow, updated_at: f.captureNow } : row),
    blocked_media: f.source.hash === null ? before.blocked_media : [...before.blocked_media,
      { sha256: f.source.hash, takedown_id: f.report.id, created_at: f.captureNow }],
  }
}

/** 真实reserve独立无活跃引用的上传，再真实claim；NULL仅显式认领前历史种子。 */
async function addDonor(f: Fixture, before: RetentionRaceSnapshot, hash: string | null) {
  const source = { id: 'extra-upload', userId: f.ids.otherOwner, key: 'uploads/other/retention-extra', hash }
  expect(await f.native.upload.reserve({ id: source.id, userId: source.userId, r2Key: source.key,
    sha256: hash ?? 'historical-null-seed', contentType: 'image/png', sizeBytes: 3, createdAt: old })).toBe('reserved')
  if (hash === null) {
    // 不是合法writer重写immutable hash：只构造历史NULL来源的明确测试起点。
    await f.h.database.execute(`UPDATE uploads SET sha256=NULL WHERE id=${f.h.d1 ? '?' : '$1'}`, [source.id])
  }
  f.present.add(source.key)
  const seeded: RetentionRaceSnapshot = { ...before, uploads: [...before.uploads, {
    id: source.id, user_id: source.userId, r2_key: source.key, sha256: hash, content_type: 'image/png',
    size_bytes: 3, created_at: old, expired_at: null, write_state: 'pending',
  }] }
  const donor = expectedRetentionClaim(source, f.now)
  expect(await f.native.retention.claimUpload({ uploadId: source.id, eligibleBefore: f.uploadBefore, now: f.now }))
    .toEqual({ kind: 'prepared', ...donor })
  const expected = withRetentionClaim(seeded, donor)
  await assertRetentionRaceSnapshot(f, expected, [...Object.values(f.keys), source.key])
  const target: MediaCleanupTargetRow = {
    operation_id: f.operation.id, kind: 'upload', target_id: source.id, user_id: source.userId,
    r2_key: source.key, poster_key: null, refund_required: 0, notify_owner: 0, captured_live: 0,
  }
  return { source, donor, target, expected }
}

/** 真实适配器后继注册才运行；逐项比较完整返回和十七表，而非只看目标数量。 */
async function captureAndAssert(f: Fixture, factory: RetentionInheritanceFactory,
  before: RetentionRaceSnapshot, targets: MediaCleanupTargetRow[], keys = Object.values(f.keys)) {
  const ordered = [...targets].sort((a, b) => a.kind.localeCompare(b.kind) || a.target_id.localeCompare(b.target_id))
  const operation = { ...f.operation, status: 'prepared', prepared_at: f.captureNow }
  expect(await factory(f.h).captureReport(f.captureCommand)).toEqual({ kind: 'prepared', operation, targets: ordered })
  const expected = expectedRetentionCapture(f, before, targets)
  await assertRetentionRaceSnapshot(f, expected, keys)
  for (const user of expected.users) expect(user.credits).toBe(10)
  return expected
}

/** 本叶只声明共享正向合同，不注册实际或假capture，不声称继承业务已通过。 */
export function registerMediaRetentionInheritanceContract(backend: BusinessBackend, factory: RetentionInheritanceFactory) {
  describe(`${backend}上传到期目标跨类型继承正向合同`, () => {
    for (const hash of [null, 'known-hash', '']) {
      it(`同upload恢复hash=${String(hash)}，空串键保持且借来上传不计live/通知`, async () => {
        const f = await setupMediaRetentionInheritanceFixture(backend, hash, hash === '' ? '' : undefined)
        try {
          await captureAndAssert(f, factory, f.expectedBefore, expectedRetentionInheritedTargets(f.source.key))
        } finally { await f.h.close() }
      })
    }

    it('同hash跨owner真实reserve/claim继承独立单upload，不触碰隔离活跃来源', async () => {
      const f = await setupMediaRetentionInheritanceFixture(backend, 'shared-hash')
      try {
        const extra = await addDonor(f, f.expectedBefore, 'shared-hash')
        expect(extra.donor.operation.sha256).toBeNull()
        expect(extra.donor.operation.source_sha256).toBe('shared-hash')
        await captureAndAssert(f, factory, extra.expected,
          [...expectedRetentionInheritedTargets(f.source.key), extra.target], [...Object.values(f.keys), extra.source.key])
      } finally { await f.h.close() }
    })

    for (const relation of ['different-hash', 'other-null'] as const) {
      it(`${relation}独立上传不能扩散，NULL不是跨上传的hash关联`, async () => {
        const hash = relation === 'other-null' ? null : 'source-hash'
        const f = await setupMediaRetentionInheritanceFixture(backend, hash)
        try {
          const extra = await addDonor(f, f.expectedBefore, relation === 'other-null' ? null : 'different-hash')
          await captureAndAssert(f, factory, extra.expected, expectedRetentionInheritedTargets(f.source.key),
            [...Object.values(f.keys), extra.source.key])
        } finally { await f.h.close() }
      })
    }

    it('completed donor是明确历史过滤，不能冒称实际retention执行器完成', async () => {
      const f = await setupMediaRetentionInheritanceFixture(backend)
      try {
        const marker = f.h.d1 ? '?' : '$1'
        // 只构造既有completed历史资格，不调用不存在的A执行器或伪称物理对象已删除。
        await f.h.database.execute(`UPDATE media_cleanup_operations SET status='completed',completed_at='2035-02-10T01:00:00.000Z'
          WHERE id=${marker}`, [f.donor.operation.id])
        const before: RetentionRaceSnapshot = { ...f.expectedBefore,
          media_cleanup_operations: f.expectedBefore.media_cleanup_operations.map(row => row.id === f.donor.operation.id
            ? { ...row, status: 'completed', completed_at: '2035-02-10T01:00:00.000Z' } : row),
        }
        await assertRetentionRaceSnapshot(f, before, Object.values(f.keys))
        await captureAndAssert(f, factory, before, expectedRetentionInheritedTargets(f.source.key).filter(row => row.kind === 'generation'))
      } finally { await f.h.close() }
    })

    it('B prepared重放无视后来donor及新hash/时间，完整冻结值与财务不重写', async () => {
      const f = await setupMediaRetentionInheritanceFixture(backend, 'original-hash')
      try {
        const targets = expectedRetentionInheritedTargets(f.source.key)
        const captured = await captureAndAssert(f, factory, f.expectedBefore, targets)
        // 原hash已被阻断，后来的真实writer只能预约另hash；重放参数不能重定向到它。
        const later = await addDonor(f, captured, 'later-hash')
        const operation = { ...f.operation, status: 'prepared', prepared_at: f.captureNow }
        expect(await factory(f.h).captureReport({ operationId: f.operation.id,
          sha256: 'later-hash', now: '2035-03-01T00:00:00.000Z' }))
          .toEqual({ kind: 'existing', operation, targets })
        await assertRetentionRaceSnapshot(f, later.expected, [...Object.values(f.keys), later.source.key])
      } finally { await f.h.close() }
    })
  })
}
