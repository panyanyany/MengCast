import type { MediaCleanupCaptureStore, MediaCleanupOperationRow, MediaCleanupTargetRow } from '../../src/server/media-cleanup-store'
import { createD1MediaCleanupReportStore } from '../../src/server/platform/database/d1-media-cleanup-report-store'
import { createPostgresMediaCleanupReportStore } from '../../src/server/platform/database/postgres-media-cleanup-report-store'
import { setupFinishFixture, finishSnapshot } from './media-cleanup-finish-fixture'
import type { BusinessBackend } from './business-harness'

export type InheritanceHarness = Awaited<ReturnType<typeof setupFinishFixture>>
export type InheritanceFactory = (h: InheritanceHarness, observe?: (error: unknown) => void) => MediaCleanupCaptureStore
export const inheritanceCommand = { operationId: 'report:b', sha256: 'hash', now: '2035-02-01' }
export { finishSnapshot as inheritanceSnapshot }

/** 通过真实认领冻结后继来源；已逻辑下架不等于物理成功，仍须保留恢复计划。 */
export async function reserveInheritance(h: InheritanceHarness, reportId: string, generationId = 'source') {
  const markers = h.d1 ? '?,?,?,?,?' : '$1,$2,$3,$4,$5'
  await h.database.execute(`INSERT INTO takedown_requests(id,reporter_name,reporter_email,content_ref,generation_id,reason,due_at,created_at)
    VALUES (${markers},'copyright','2036','2035')`, [reportId, '举报人', 'reporter@example.com', 'ref', generationId])
  const claims = h.d1 ? createD1MediaCleanupReportStore(h.d1) : createPostgresMediaCleanupReportStore(h.pool!)
  const result = await claims.reserveReport({ reportId, action: 'remove', generationId: null, adminId: 'next-admin', note: '恢复', now: '2035-01-04' })
  if (!('operation' in result)) throw new Error('Inheritance fixture reservation failed')
  return result.operation
}

/** 复用真实捕获和原路退款夹具；A保留作者责任，B只有持久来源而未执行捕获。 */
export async function setupInheritance(backend: BusinessBackend) {
  const h = await setupFinishFixture(backend)
  try {
    const operation = await reserveInheritance(h, 'b')
    const donorTargets = await h.database.query<MediaCleanupTargetRow>("SELECT * FROM media_cleanup_targets WHERE operation_id='report:report' ORDER BY kind,target_id")
    return { ...h, nextOperation: operation, donorTargets }
  } catch (error) {
    await h.close()
    throw error
  }
}

/** 复制持久计划供排除、重复快照和冲突测试；不修改账户、退款或业务状态。 */
export async function cloneInheritanceDonor(h: InheritanceHarness, id: string, changes: Partial<MediaCleanupOperationRow> = {}) {
  const original = await h.database.first<MediaCleanupOperationRow>("SELECT * FROM media_cleanup_operations WHERE id='report:report'")
  if (!original) throw new Error('Inheritance donor is missing')
  const row = { ...original, id, report_id: null, ...changes }
  const markers = Object.keys(row).map((_, i) => h.d1 ? '?' : `$${i + 1}`).join(',')
  await h.database.execute(`INSERT INTO media_cleanup_operations(${Object.keys(row).join(',')}) VALUES (${markers})`, Object.values(row))
  const marker = h.d1 ? '?' : '$1'
  await h.database.execute(`INSERT INTO media_cleanup_targets(operation_id,kind,target_id,user_id,r2_key,poster_key,refund_required,notify_owner,captured_live)
    SELECT ${marker},kind,target_id,user_id,r2_key,poster_key,refund_required,notify_owner,captured_live
    FROM media_cleanup_targets WHERE operation_id='report:report'`, [id])
}

/** 独立完整行期望：借来的物理目标保留退款资格，本次不获取作者通知或首次计数。 */
export function inheritedTargets(operationId = 'report:b'): MediaCleanupTargetRow[] {
  return [
    { operation_id: operationId, kind: 'generation', target_id: 'finished', user_id: 'owner', r2_key: 'outputs/final', poster_key: 'outputs/poster', refund_required: 0, notify_owner: 0, captured_live: 0 },
    { operation_id: operationId, kind: 'generation', target_id: 'source', user_id: 'owner', r2_key: null, poster_key: null, refund_required: 1, notify_owner: 0, captured_live: 0 },
    { operation_id: operationId, kind: 'upload', target_id: 'upload', user_id: 'owner', r2_key: 'uploads/original', poster_key: null, refund_required: 0, notify_owner: 0, captured_live: 0 },
  ]
}
