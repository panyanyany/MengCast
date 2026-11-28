import type { MediaCleanupOperationRow, MediaCleanupTargetRow } from '../../src/server/media-cleanup-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { missingRefundSnapshot } from './missing-generation-refund-contract'

export const recoveryNow = '2035-01-05T00:10:00.000Z'
export const recoveryEligibleBefore = '2035-01-05T00:05:00.000Z'
export const recoveryOldAttempt = '2035-01-05T00:01:00.000Z'
const createdAt = '2035-01-01T00:00:00.000Z'
export type RecoveryOperationSeed = Pick<MediaCleanupOperationRow, 'id'> & Partial<MediaCleanupOperationRow>
type Harness = Awaited<ReturnType<typeof createBusinessHarness>>

/** 由请求前已知种子生成全字段持久期望，不读actual补充冻结身份或状态。 */
export function recoveryOperation(seed: RecoveryOperationSeed): MediaCleanupOperationRow {
  return {
    kind: 'takedown', status: 'reserved', created_at: createdAt,
    source_id: 'generation', report_id: `report:${seed.id}`, action: 'remove', admin_id: 'frozen-admin',
    resolution_note: "原说明\n含'引号与😀", source_upload_id: 'upload', source_user_id: 'owner',
    source_r2_key: "uploads/图'像", source_sha256: 'source-hash', source_upload_expired_at: null,
    sha256: null, prepared_at: seed.status === 'prepared' || seed.status === 'completed' ? createdAt : null,
    completed_at: seed.status === 'completed' ? createdAt : null, last_attempt_at: null,
    ...seed,
  }
}

/** 故意逆序插入同刻/同创建时间记录，排序证据不能来自插入顺序。 */
export const recoverySeeds: readonly RecoveryOperationSeed[] = [
  { id: 'null-b' },
  { id: 'null-a' },
  { id: 'old-prepared', status: 'prepared', last_attempt_at: recoveryOldAttempt, sha256: 'captured-hash' },
  { id: 'same-b', last_attempt_at: recoveryEligibleBefore },
  { id: 'same-a', last_attempt_at: recoveryEligibleBefore },
  { id: 'recent', last_attempt_at: recoveryNow },
  { id: 'completed', status: 'completed' },
  { id: 'retention-upload', kind: 'retention_upload', report_id: null, action: null, admin_id: null },
  { id: 'retention-output', kind: 'retention_output', status: 'prepared', report_id: null, action: null, admin_id: null },
  { id: "损坏'计划😀", report_id: null, action: null, admin_id: null, resolution_note: null },
]

/** 只包裹真实调用记录原异常对象和stack；不提供恢复store或替代数据库结果。 */
export function observeRecoveryCall<Args extends unknown[], Result>(invoke: (...args: Args) => Promise<Result>) {
  let original: unknown
  let stack: string | undefined
  return {
    original: () => original,
    stack: () => stack,
    async invoke(...args: Args): Promise<Result> {
      try { return await invoke(...args) } catch (error) {
        original = error
        stack = error instanceof Error ? error.stack : undefined
        throw error
      }
    },
  }
}

/** 复用业务十六表并补GC行，attempt变化不得掩盖来源、账务、目标或其它计划变化。 */
export async function recoveryStoreSnapshot(h: Harness): Promise<Record<string, Record<string, unknown>[]>> {
  return { ...await missingRefundSnapshot(h),
    media_gc_state: await h.database.query<Record<string, unknown>>('SELECT * FROM media_gc_state ORDER BY prefix'),
  }
}

/** 只建真实隔离多计划/业务种子，不实现候选选择、认领SQL或未来runner。 */
export async function setupTakedownRecoveryStoreFixture(
  backend: BusinessBackend,
  seeds: readonly RecoveryOperationSeed[] = recoverySeeds,
) {
  const h = await createBusinessHarness(backend)
  const markers = (count: number) => Array.from({ length: count }, (_, i) => h.d1 ? '?' : `$${i + 1}`).join(',')
  const operations = seeds.map(recoveryOperation)
  const targets: MediaCleanupTargetRow[] = operations.filter(row => row.status === 'prepared').map(row => ({
    operation_id: row.id, kind: 'generation', target_id: 'generation', user_id: 'owner',
    r2_key: `outputs/${row.id}`, poster_key: "posters/封'面😀", refund_required: 0, notify_owner: 1, captured_live: 1,
  }))
  try {
    await h.seed({ userId: 'owner', orderId: 'order', generationId: 'generation' })
    await h.database.execute(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at)
      VALUES ('upload','owner','uploads/original','image/png',8,'2035')`)
    for (const operation of operations) {
      if (operation.report_id !== null) {
        await h.database.execute(`INSERT INTO takedown_requests
          (id,reporter_name,reporter_email,content_ref,generation_id,reason,due_at,created_at)
          VALUES (${markers(8)})`, [operation.report_id, '举报人', 'reporter@example.com', 'ref',
          'generation', 'copyright', '2036', createdAt])
      }
      await h.database.execute(`INSERT INTO media_cleanup_operations(${Object.keys(operation).join(',')})
        VALUES (${markers(Object.keys(operation).length)})`, Object.values(operation))
    }
    for (const target of targets) {
      await h.database.execute(`INSERT INTO media_cleanup_targets(${Object.keys(target).join(',')})
        VALUES (${markers(Object.keys(target).length)})`, Object.values(target))
    }
    return {
      h, operations, targets, before: await recoveryStoreSnapshot(h),
      snapshot: () => recoveryStoreSnapshot(h),
      /** 原生UPDATE尾CHECK仅拦attempt修改；不替代未来claim返回或伪造错误。 */
      async installAttemptFailure() {
        await h.database.execute('CREATE TABLE recovery_attempt_guard(ok INTEGER CONSTRAINT recovery_attempt_check CHECK(ok=1))')
        if (h.d1) {
          await h.database.execute(`CREATE TRIGGER recovery_attempt_guard AFTER UPDATE OF last_attempt_at ON media_cleanup_operations
            WHEN NEW.last_attempt_at IS NOT OLD.last_attempt_at
            BEGIN INSERT INTO recovery_attempt_guard VALUES(0); END`)
        } else {
          await h.database.execute(`CREATE FUNCTION recovery_attempt_guard() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN IF NEW.last_attempt_at IS DISTINCT FROM OLD.last_attempt_at THEN
            INSERT INTO recovery_attempt_guard VALUES(0); END IF; RETURN NEW; END $$`)
          await h.database.execute(`CREATE TRIGGER recovery_attempt_guard AFTER UPDATE OF last_attempt_at ON media_cleanup_operations
            FOR EACH ROW EXECUTE FUNCTION recovery_attempt_guard()`)
        }
      },
      /** 只移除本夹具触发器，不改业务行或复活已推进attempt。 */
      async recoverAttemptFailure() {
        await h.database.execute(`DROP TRIGGER recovery_attempt_guard${h.d1 ? '' : ' ON media_cleanup_operations'}`)
      },
    }
  } catch (error) {
    await h.close()
    throw error
  }
}
