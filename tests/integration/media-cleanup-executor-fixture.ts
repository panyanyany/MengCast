import type { StorageCapability } from '../../src/server/platform/contracts'
import type { MediaCleanupTargetRow } from '../../src/server/media-cleanup-store'
import { createD1MediaCleanupQueryStore, createPostgresMediaCleanupQueryStore } from '../../src/server/platform/database/media-cleanup-query-store'
import { createD1CleanupRefundIdentityStore, createPostgresCleanupRefundIdentityStore } from '../../src/server/platform/database/cleanup-refund-identity-store'
import { createD1GenerationFailureStore } from '../../src/server/platform/database/d1-generation-failure-store'
import { createPostgresGenerationFailureStore } from '../../src/server/platform/database/postgres-generation-failure-store'
import { createD1MediaCleanupFinishStore } from '../../src/server/platform/database/d1-media-cleanup-finish-store'
import { createPostgresMediaCleanupFinishStore } from '../../src/server/platform/database/postgres-media-cleanup-finish-store'
import { createD1MediaCleanupCaptureStore } from '../../src/server/platform/database/d1-media-cleanup-capture-store'
import { createPostgresMediaCleanupCaptureStore } from '../../src/server/platform/database/postgres-media-cleanup-capture-store'
import type { BusinessBackend } from './business-harness'
import { setupFinishFixture } from './media-cleanup-finish-fixture'
import { reserveInheritance } from './media-cleanup-inheritance-fixture'
import { missingRefundSnapshot } from './missing-generation-refund-contract'

export { refundCleanupFixture, deleteCleanupFixture, deleteCleanupAccount } from './cleanup-refund-service-contract'
export { missingRefundSnapshot as executorSnapshot }
export type ExecutorHarness = Awaited<ReturnType<typeof setupFinishFixture>>
export const executorNow = '2035-01-05T00:00:00.000Z'

/** 受控对象存储只实现既有单键删除；不存在的键也成功，支持原异常及重试观察。 */
export function createCleanupObjectRecorder(targets: readonly MediaCleanupTargetRow[]) {
  const present = new Set<string>()
  for (const target of targets) {
    if (target.r2_key !== null) present.add(target.r2_key)
    if (target.poster_key !== null) present.add(target.poster_key)
  }
  const attempts: string[] = []
  const successes: string[] = []
  const failures = new Map<string, unknown>()
  const storage: Pick<StorageCapability, 'delete'> = {
    async delete(key) {
      attempts.push(key)
      if (failures.has(key)) throw failures.get(key)
      present.delete(key)
      successes.push(key)
    },
  }
  return {
    storage, present, attempts, successes,
    /** 故障持续至显式恢复，不替换异常对象或堆栈。 */
    fail(key: string, error: unknown) { failures.set(key, error) },
    /** 只恢复受控外部能力；已经成功删除的键不重新出现。 */
    recover(key: string) { failures.delete(key) },
  }
}

/** 组装真实原生查询、退款及完成能力；不实现或模拟后继执行器。 */
export function cleanupExecutorNative(h: Pick<ExecutorHarness, 'd1' | 'pool'>) {
  const query = h.d1 ? createD1MediaCleanupQueryStore(h.d1) : createPostgresMediaCleanupQueryStore(h.pool!)
  const identity = h.d1 ? createD1CleanupRefundIdentityStore(h.d1) : createPostgresCleanupRefundIdentityStore(h.pool!)
  const failure = h.d1 ? createD1GenerationFailureStore(h.d1) : createPostgresGenerationFailureStore(h.pool!)
  const finish = h.d1 ? createD1MediaCleanupFinishStore(h.d1) : createPostgresMediaCleanupFinishStore(h.pool!)
  const capture = h.d1 ? createD1MediaCleanupCaptureStore(h.d1) : createPostgresMediaCleanupCaptureStore(h.pool!)
  return { query, refund: { identity, failure, history: failure }, finish, capture }
}

/** 取实际持久目标及完整十六表基线，键集合来自捕获结果而非手填计划。 */
async function executorFixtureState(h: ExecutorHarness, operationId: string) {
  const native = cleanupExecutorNative(h)
  const operation = await native.query.findOperation(operationId)
  if (!operation || operation.status !== 'prepared') throw new Error('Executor fixture requires a prepared operation')
  const targets = await native.query.listTargets(operationId)
  return { h, operation, targets, native, objects: createCleanupObjectRecorder(targets), before: await missingRefundSnapshot(h) }
}

/** 基本计划包含真实扣费未退款任务、成片及非目标隔离行；退款必须由后继真实执行。 */
export async function setupCleanupExecutorFixture(backend: BusinessBackend) {
  const h = await setupFinishFixture(backend, 'remove', false)
  try {
    return await executorFixtureState(h, h.operation.id)
  } catch (error) {
    await h.close()
    throw error
  }
}

/** 真实零费用成片形成超过五十个目标；不改账户余额或伪造退款状态。 */
export async function setupLargeCleanupExecutorFixture(backend: BusinessBackend) {
  const h = await setupFinishFixture(backend, 'remove', false)
  try {
    await h.database.execute(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,sha256,created_at)
      VALUES ('large-upload','owner','uploads/large','image/png',8,'large-hash','2035')`)
    for (let index = 0; index < 52; index++) {
      await h.database.execute(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,
        upload_id,provider,status,output_r2_key,share_poster_key,created_at,updated_at)
        VALUES (${h.d1 ? '?' : '$1'},'owner','style','short',5,0,'large-upload','mock','succeeded',
        ${h.d1 ? '?,?' : '$2,$3'},'2035','2035')`,
      [`large-${String(index).padStart(3, '0')}`, `outputs/large-${index}`, `posters/large-${index}`])
    }
    const operation = await reserveInheritance(h, 'large', 'large-000')
    await cleanupExecutorNative(h).capture.captureReport({ operationId: operation.id, sha256: 'large-hash', now: executorNow })
    return await executorFixtureState(h, operation.id)
  } catch (error) {
    await h.close()
    throw error
  }
}

/** A保留prepared；调用方先做实际退款、部分对象删除或终态DELETE，再认领并捕获B。 */
export async function setupInheritedCleanupExecutorFixture(backend: BusinessBackend) {
  const fixture = await setupCleanupExecutorFixture(backend)
  return {
    ...fixture,
    /** 以仍存在的同hash成片认领B；原扣费源可已真实DELETE，不伪造缺行认领资格。 */
    async captureSuccessor() {
      const operation = await reserveInheritance(fixture.h, 'b', 'finished')
      await fixture.native.capture.captureReport({ operationId: operation.id, sha256: 'hash', now: executorNow })
      const successor = await executorFixtureState(fixture.h, operation.id)
      // A/B共享同一物理bucket；继承目标不能复活A已成功删除的对象。
      return { ...successor, objects: fixture.objects }
    },
  }
}
