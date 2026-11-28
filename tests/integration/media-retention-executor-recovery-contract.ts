import { describe, expect, it } from 'vitest'
import { executeMediaRetention } from '../../src/server/media-retention-executor'
import { executeMediaCleanup } from '../../src/server/media-cleanup-executor'
import { createD1MediaRetentionFinishStore } from '../../src/server/platform/database/d1-media-retention-finish-store'
import { createPostgresMediaRetentionFinishStore } from '../../src/server/platform/database/postgres-media-retention-finish-store'
import type { BusinessBackend } from './business-harness'
import { setupMediaRetentionOutputInheritanceFixture, expectedRetentionOutputCapture,
  expectedRetentionOutputInheritedTargets } from './media-retention-output-inheritance-fixture'
import { cleanupExecutorNative, createCleanupObjectRecorder } from './media-cleanup-executor-fixture'
import { assertRetentionRaceSnapshot, boundedRetention, type RetentionRaceSnapshot } from './media-retention-race-support'

export const recoveryNow = '2035-02-14T00:00:00.000Z'
export const secondRecoveryNow = '2035-02-15T00:00:00.000Z'
export type RecoveryFixture = Awaited<ReturnType<typeof setupRecoveryFixture>>

/** 沿实际A认领+B预留组装原生依赖；完整对象Set包含隔离文件和备份。 */
export async function setupRecoveryFixture(backend: BusinessBackend) {
  const f = await setupMediaRetentionOutputInheritanceFixture(backend)
  const native = cleanupExecutorNative(f.h)
  const finish = f.h.d1 ? createD1MediaRetentionFinishStore(f.h.d1) : createPostgresMediaRetentionFinishStore(f.h.pool!)
  const objects = createCleanupObjectRecorder(expectedRetentionOutputInheritedTargets())
  const storage = { async delete(key: string) {
    await objects.storage.delete(key)
    f.present.delete(key)
  } }
  return { ...f, cleanup: native, finish, objects, storage }
}

/** 完整允许写来自独立种子与命令；不使用actual结果回填计划或报告。 */
export function expectedRecoveryFinish(f: RecoveryFixture, before: RetentionRaceSnapshot, which: 'A' | 'B', now: string) {
  const operation = which === 'A' ? f.donor.operation : { ...f.operation, status: 'prepared', prepared_at: f.captureNow }
  return { ...before,
    media_cleanup_operations: before.media_cleanup_operations.map(row => row.id === operation.id
      ? { ...operation, status: 'completed', completed_at: now } : row),
    generations: before.generations.map(row => row.id === f.ids.generation
      ? { ...row, output_r2_key: null, share_poster_key: null, updated_at: now } : row),
    takedown_requests: before.takedown_requests.map(row => which === 'B' && row.id === f.report.id
      ? { ...f.report, status: 'removed', generation_id: f.operation.source_id, resolved_by: f.operation.admin_id,
        resolution_note: f.operation.resolution_note, resolved_at: now } : row),
  }
}

/** B的首次完成分类保持捕获CASE，过期成片仍live且不退款。 */
export function expectedRecoveryBResult(f: RecoveryFixture, now: string) {
  return { kind: 'completed', operation: { ...f.operation, status: 'completed', prepared_at: f.captureNow, completed_at: now },
    report: { ...f.report, status: 'removed', generation_id: f.operation.source_id, resolved_by: f.operation.admin_id,
      resolution_note: f.operation.resolution_note, resolved_at: now },
    generations: 1, uploads: 1, blocked: false, owners: [{ userId: f.ids.owner, videos: 1 }] }
}

/** 两库实际捕获；目标/全表期望沿字面计划独立构造。 */
export async function captureRecoveryB(f: RecoveryFixture, before = f.before) {
  const targets = expectedRetentionOutputInheritedTargets()
  expect(await f.cleanup.capture.captureReport(f.captureCommand)).toEqual({ kind: 'prepared',
    operation: { ...f.operation, status: 'prepared', prepared_at: f.captureNow }, targets })
  const expected = expectedRetentionOutputCapture(f, before, targets)
  return expected
}

/** 只使用既有单键能力，重删不存在的对象合法，不承诺跨调用exactly-once。 */
export function recoveryKeys(f: RecoveryFixture, deleted: readonly string[]) {
  return Object.values(f.keys).filter(key => !deleted.includes(key))
}

/** 双库复用完整真实合同；对象能力为可控Set，不冒称R2运行时证据。 */
export function registerRetentionRecoveryContract(backend: BusinessBackend) {
  describe(`${backend}到期执行跨计划恢复`, () => {
    it('A已删首键后失败，B实际捕获执行，再由A新实例恢复', async () => {
      const f = await setupRecoveryFixture(backend)
      try {
        const error = new Error('A poster delete failed'), stack = error.stack
        f.objects.fail(f.keys.poster, error)
        const aDeps = { query: f.cleanup.query, finish: f.finish, objects: f.storage }
        expect(await executeMediaRetention(aDeps, f.donor.operation.id, recoveryNow).catch((e: unknown) => e)).toBe(error)
        expect(error.stack).toBe(stack)
        expect(f.objects.attempts).toEqual([f.keys.output, f.keys.poster])
        await assertRetentionRaceSnapshot(f, f.before, recoveryKeys(f, [f.keys.output]))
        f.objects.recover(f.keys.poster)
        const captured = await captureRecoveryB(f)
        await assertRetentionRaceSnapshot(f, captured, recoveryKeys(f, [f.keys.output]))
        expect(await executeMediaCleanup({ ...f.cleanup, objects: f.storage }, f.operation.id, recoveryNow))
          .toEqual(expectedRecoveryBResult(f, recoveryNow))
        const bDone = expectedRecoveryFinish(f, captured, 'B', recoveryNow)
        const deleted = [f.keys.output, f.keys.poster, f.keys.upload]
        await assertRetentionRaceSnapshot(f, bDone, recoveryKeys(f, deleted))
        // 新实例仅重用实际数据库连接池和对象能力，不缓存先前计划或完成结果。
        const fresh = cleanupExecutorNative(f.h)
        const finish = f.h.d1 ? createD1MediaRetentionFinishStore(f.h.d1) : createPostgresMediaRetentionFinishStore(f.h.pool!)
        expect(await executeMediaRetention({ query: fresh.query, finish, objects: f.storage }, f.donor.operation.id, secondRecoveryNow))
          .toEqual({ kind: 'completed', operation: { ...f.donor.operation, status: 'completed', completed_at: secondRecoveryNow } })
        const done = expectedRecoveryFinish(f, bDone, 'A', secondRecoveryNow)
        expect(f.objects.attempts).toEqual([f.keys.output, f.keys.poster, f.keys.output, f.keys.poster, f.keys.upload,
          f.keys.output, f.keys.poster])
        await assertRetentionRaceSnapshot(f, done, recoveryKeys(f, deleted))
        const attempts = [...f.objects.attempts]
        expect(await executeMediaRetention({ query: fresh.query, finish, objects: f.storage }, f.donor.operation.id,
          '2036-01-01T00:00:00.000Z')).toEqual({ kind: 'existing', operation: {
          ...f.donor.operation, status: 'completed', completed_at: secondRecoveryNow } })
        const bResult = expectedRecoveryBResult(f, recoveryNow)
        expect(await executeMediaCleanup({ ...fresh, objects: f.storage }, f.operation.id, '2036-01-01T00:00:00.000Z'))
          .toEqual({ kind: 'existing', operation: bResult.operation, report: bResult.report })
        expect(f.objects.attempts).toEqual(attempts)
        await assertRetentionRaceSnapshot(f, done, recoveryKeys(f, deleted))
      } finally { await f.h.close() }
    })

    it('同A双执行器已读prepared并删除后，实际完成仅一个赢家', async () => {
      const f = await setupRecoveryFixture(backend)
      let release: () => void = () => {}, both: () => void = () => {}
      const gate = new Promise<void>(resolve => { release = resolve })
      const reached = new Promise<void>(resolve => { both = resolve })
      const tasks: Array<ReturnType<typeof executeMediaRetention>> = []
      try {
        let posters = 0
        const objects = { async delete(key: string) {
          await f.storage.delete(key)
          if (key === f.keys.poster) {
            if (++posters === 2) both()
            await gate
          }
        } }
        for (let i = 0; i < 2; i++) tasks.push(executeMediaRetention({ query: cleanupExecutorNative(f.h).query,
          finish: f.h.d1 ? createD1MediaRetentionFinishStore(f.h.d1) : createPostgresMediaRetentionFinishStore(f.h.pool!), objects },
        f.donor.operation.id, recoveryNow))
        // 成功门来自双方真实外部删除返回，超时只作为失败上限，门外没有DB事务。
        await boundedRetention(Promise.race([reached, Promise.all(tasks).then(() => {
          throw new Error('Executors ended before both delete gates')
        })]))
        expect(posters).toBe(2)
        await assertRetentionRaceSnapshot(f, f.before, recoveryKeys(f, [f.keys.output, f.keys.poster]))
        release()
        const results = await boundedRetention(Promise.all(tasks))
        expect(results.map(row => row.kind).sort()).toEqual(['completed', 'existing'])
        for (const result of results) expect(result.operation).toEqual({ ...f.donor.operation,
          status: 'completed', completed_at: recoveryNow })
        expect(f.objects.attempts.filter(key => key === f.keys.output)).toHaveLength(2)
        expect(f.objects.attempts.filter(key => key === f.keys.poster)).toHaveLength(2)
        const done = expectedRecoveryFinish(f, f.before, 'A', recoveryNow)
        await assertRetentionRaceSnapshot(f, done, recoveryKeys(f, [f.keys.output, f.keys.poster]))
        const attempts = [...f.objects.attempts]
        expect((await executeMediaRetention({ query: cleanupExecutorNative(f.h).query, finish: f.finish,
          objects: f.storage }, f.donor.operation.id, secondRecoveryNow)).kind).toBe('existing')
        expect(f.objects.attempts).toEqual(attempts)
        await assertRetentionRaceSnapshot(f, done, recoveryKeys(f, [f.keys.output, f.keys.poster]))
      } finally {
        release()
        await Promise.allSettled(tasks)
        await f.h.close()
      }
    })
  })
}
