import { describe, expect, it } from 'vitest'
import { setupMediaRetentionOutputInheritanceFixture, expectedRetentionOutputInheritedTargets,
  expectedRetentionOutputCapture } from './media-retention-output-inheritance-fixture'
import { assertRetentionRaceSnapshot } from './media-retention-race-support'

/** 仅证明真实claim/reserve种子与独立期望；本叶没有capture工厂或业务通过声明。 */
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}成片责任继承真实种子支撑`, () => {
  for (const hash of [null, 'known-hash', '']) it(`hash=${String(hash)}真实Aprepared/Breserved，原upload仍live`, async () => {
    const f = await setupMediaRetentionOutputInheritanceFixture(backend, hash)
    try {
      const keys = Object.values(f.keys)
      await assertRetentionRaceSnapshot(f, f.expectedBefore, keys)
      expect(f.expectedBefore.generations.find(row => row.id === f.ids.generation)).toMatchObject({
        status: 'succeeded', expired_at: f.now, removed_at: null, output_r2_key: f.keys.output,
        share_poster_key: f.keys.poster, share_id: 'retention-share' })
      expect(f.expectedBefore.uploads.find(row => row.id === f.ids.upload)).toMatchObject({
        expired_at: null, r2_key: f.keys.upload, sha256: hash })
      expect(f.operation).toMatchObject({ status: 'reserved', source_upload_expired_at: null, source_sha256: hash })
      expect(f.donor.operation).toMatchObject({ kind: 'retention_output', status: 'prepared', source_sha256: hash })
      expect(f.expectedBefore.media_cleanup_targets).toEqual(f.donor.targets)
      for (const user of f.expectedBefore.users) expect(user.credits).toBe(10)

      // 未来期望只计算已知字段；计算它不能修改当前实际持久状态或原预期对象。
      const targets = expectedRetentionOutputInheritedTargets()
      expect(targets).toEqual([
        { operation_id: f.operation.id, kind: 'generation', target_id: 'source', user_id: 'owner',
          r2_key: 'outputs/owner/source.mp4', poster_key: 'outputs/owner/source-share.jpg',
          refund_required: 0, notify_owner: 1, captured_live: 1 },
        { operation_id: f.operation.id, kind: 'upload', target_id: 'upload', user_id: 'owner',
          r2_key: "uploads/owner/旧'原图😀", poster_key: null, refund_required: 0, notify_owner: 0, captured_live: 1 },
      ])
      const future = expectedRetentionOutputCapture(f, f.expectedBefore, targets)
      expect(future.media_cleanup_operations).toEqual([f.donor.operation,
        { ...f.operation, status: 'prepared', prepared_at: f.captureNow }])
      expect(future.media_cleanup_targets).toEqual([...f.donor.targets, ...targets])
      expect(future.uploads.find(row => row.id === 'upload')?.expired_at).toBe(f.captureNow)
      expect(future.generations.find(row => row.id === 'source')).toMatchObject({ expired_at: f.now,
        removed_at: f.captureNow, updated_at: f.captureNow, output_r2_key: f.keys.output, share_poster_key: f.keys.poster })
      expect(future.blocked_media).toEqual(hash === null ? [] : [{ sha256: hash,
        takedown_id: 'retention-inheritance', created_at: f.captureNow }])
      await assertRetentionRaceSnapshot(f, f.expectedBefore, keys)
    } finally { await f.h.close() }
  })
})
