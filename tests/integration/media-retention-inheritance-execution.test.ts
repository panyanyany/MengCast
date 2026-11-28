import { describe, expect, it } from 'vitest'
import { executeMediaCleanup } from '../../src/server/media-cleanup-executor'
import { setupMediaRetentionInheritanceFixture, expectedRetentionInheritedTargets } from './media-retention-inheritance-fixture'
import { expectedRetentionCapture } from './media-retention-inheritance-contract'
import { cleanupExecutorNative, createCleanupObjectRecorder } from './media-cleanup-executor-fixture'
import { assertRetentionRaceSnapshot, type RetentionRaceSnapshot } from './media-retention-race-support'

const now = '2035-02-13T00:00:00.000Z'

for (const backend of ['d1', 'postgres'] as const) {
  describe(`${backend}真实下架执行继承的上传到期责任`, () => {
    for (const { hash, blocked } of [{ hash: null, blocked: false },
      { hash: 'known-hash', blocked: true }, { hash: '', blocked: true }]) {
      it(`正常执行hash=${String(hash)}，空hash也明确blocked true`, async () => {
        await executeScenario(backend, hash, blocked, false)
      })
    }
    it('原始upload删除错误保留已删成片，实际重试后完成且重放零删除', async () => {
      await executeScenario(backend, 'recovery-hash', true, true)
    })
  })
}

/** 只替换外部单键删除；查询、退款资格和完成均为实际原生实现。 */
async function executeScenario(backend: 'd1' | 'postgres', hash: string | null, expectedBlocked: boolean, fail: boolean) {
  const f = await setupMediaRetentionInheritanceFixture(backend, hash, hash === '' ? '' : undefined)
  try {
    const native = cleanupExecutorNative(f.h)
    const targets = expectedRetentionInheritedTargets(f.source.key)
    const operation = { ...f.operation, status: 'prepared', prepared_at: f.captureNow }
    expect(await native.capture.captureReport(f.captureCommand)).toEqual({ kind: 'prepared', operation, targets })
    const prepared = expectedRetentionCapture(f, f.expectedBefore, targets)
    const objects = createCleanupObjectRecorder(targets)
    for (const key of Object.values(f.keys)) objects.present.add(key)
    const observed = { ...f, present: objects.present }
    const allKeys = Object.values(f.keys)
    await assertRetentionRaceSnapshot(observed, prepared, allKeys)
    const deps = { ...native, objects: objects.storage }
    if (fail) {
      const original = new Error('retention inherited upload storage failure')
      const stack = original.stack
      objects.fail(f.source.key, original)
      const error = await executeMediaCleanup(deps, operation.id, now).catch((reason: unknown) => reason)
      expect(error).toBe(original)
      expect(original.stack).toBe(stack)
      expect(objects.attempts).toEqual([f.keys.output, f.keys.poster, f.source.key])
      expect(objects.successes).toEqual([f.keys.output, f.keys.poster])
      await assertRetentionRaceSnapshot(observed, prepared,
        allKeys.filter(key => key !== f.keys.output && key !== f.keys.poster))
      objects.recover(f.source.key)
    }
    const completedOperation = { ...operation, status: 'completed', completed_at: now }
    const report = { ...f.report, status: 'removed', generation_id: operation.source_id,
      resolved_by: operation.admin_id, resolution_note: operation.resolution_note, resolved_at: now }
    expect(await executeMediaCleanup(deps, operation.id, now)).toEqual({ kind: 'completed',
      operation: completedOperation, report, generations: 1, uploads: 0,
      blocked: expectedBlocked, owners: [{ userId: 'owner', videos: 1 }] })
    // 完成只更新B、原报告及源成片指针；donor、旧expired、财务和隔离行完整保持。
    const expected: RetentionRaceSnapshot = { ...prepared,
      media_cleanup_operations: prepared.media_cleanup_operations.map(row => row.id === operation.id ? completedOperation : row),
      takedown_requests: prepared.takedown_requests.map(row => row.id === report.id ? report : row),
      generations: prepared.generations.map(row => row.id === f.ids.generation
        ? { ...row, output_r2_key: null, share_poster_key: null, updated_at: now } : row),
    }
    const remaining = allKeys.filter(key => key !== f.keys.output && key !== f.keys.poster && key !== f.source.key)
    await assertRetentionRaceSnapshot(observed, expected, remaining)
    expect(objects.attempts).toEqual(fail
      ? [f.keys.output, f.keys.poster, f.source.key, f.keys.output, f.keys.poster, f.source.key]
      : [f.keys.output, f.keys.poster, f.source.key])
    const beforeReplay = [...objects.attempts]
    expect(await executeMediaCleanup({ ...cleanupExecutorNative(f.h), objects: objects.storage }, operation.id,
      '2035-03-01T00:00:00.000Z')).toEqual({ kind: 'existing', operation: completedOperation, report })
    expect(objects.attempts).toEqual(beforeReplay)
    await assertRetentionRaceSnapshot(observed, expected, remaining)
  } finally { await f.h.close() }
}
