import { ledgerStatements, type LedgerEntry } from '../../src/server/credits'
import type { MediaCleanupFinishStore } from '../../src/server/media-cleanup-store'
import type { TakedownRow } from '../../src/server/types'
import { createD1MediaCleanupReportStore } from '../../src/server/platform/database/d1-media-cleanup-report-store'
import { createPostgresMediaCleanupReportStore } from '../../src/server/platform/database/postgres-media-cleanup-report-store'
import { createD1MediaCleanupCaptureStore } from '../../src/server/platform/database/d1-media-cleanup-capture-store'
import { createPostgresMediaCleanupCaptureStore } from '../../src/server/platform/database/postgres-media-cleanup-capture-store'
import { createD1GenerationFailureStore } from '../../src/server/platform/database/d1-generation-failure-store'
import { createPostgresGenerationFailureStore } from '../../src/server/platform/database/postgres-generation-failure-store'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

export type FinishHarness = Awaited<ReturnType<typeof createBusinessHarness>>
export type FinishFactory = (h: FinishHarness, observe?: (error: unknown) => void) => MediaCleanupFinishStore
export const finishCommand = { operationId: 'report:report', now: '2035-01-03T00:00:00.000Z' }
const capturedAt = '2035-01-02T00:00:00.000Z'
const tables = ['media_cleanup_operations', 'media_cleanup_targets', 'uploads', 'generations', 'takedown_requests',
  'users', 'orders', 'sessions', 'credit_ledger', 'credit_grants', 'credit_allocations', 'admin_audit', 'email_outbox', 'blocked_media']

/** 全行业务及财务快照；成功仅允许约定字段变化，拒绝和尾错必须全部零写。 */
export async function finishSnapshot(h: FinishHarness) {
  const result: Record<string, Record<string, unknown>[]> = {}
  for (const table of tables) {
    const order = table === 'media_cleanup_targets' ? 'operation_id,kind,target_id' : '1,2'
    result[table] = await h.database.query(`SELECT * FROM ${table} ORDER BY ${order}`)
  }
  return result
}

/** 真实认领、捕获和原路退款构造计划；跳过退款仅用于未就绪拒绝场景。 */
export async function setupFinishFixture(backend: BusinessBackend, action: 'remove' | 'reject' = 'remove', refund = true) {
  const h = await createBusinessHarness(backend)
  try {
    await h.seed({ userId: 'owner', orderId: 'order', generationId: 'source' })
    await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('other','other@example.com','2035')")
    for (const entry of [
      { userId: 'owner', delta: 20, reason: 'purchase', idempotencyKey: 'fixture:finish:grant' },
      { userId: 'owner', delta: -10, reason: 'generation', refId: 'source', idempotencyKey: 'generation:source' },
    ] satisfies LedgerEntry[]) {
      if (h.d1) await h.d1.batch(ledgerStatements(h.d1, entry))
      else await postPostgresLedger(h.pool!, entry)
    }
    await h.database.execute(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,sha256,created_at)
      VALUES ('upload','owner','uploads/original','image/png',8,'hash','2035'),
      ('isolated-upload','other','uploads/isolated','image/png',9,'different-hash','2035')`)
    // 不同hash的他人成片保持可访问，防止无WHERE或范围过宽的清键误伤。
    // 零费用已完成任务保留成片、海报、分享与成本，核对收尾不能扩大修改字段。
    await h.database.execute(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,
      upload_id,provider,status,output_r2_key,share_poster_key,share_id,shared_at,provider_cost_cents,attempts,created_at,updated_at)
      VALUES ('finished','owner','style','short',5,0,'upload','mock','succeeded','outputs/final','outputs/poster','share-finished','2035',7,2,'2035','2035'),
      ('isolated','other','style','short',5,0,'isolated-upload','mock','succeeded','outputs/isolated','outputs/isolated-poster','share-isolated','2035',9,3,'2035','2035')`)
    await h.database.execute(`INSERT INTO takedown_requests(id,reporter_name,reporter_email,content_ref,generation_id,reason,due_at,created_at)
      VALUES ('report','举报人','reporter@example.com','ref','source','copyright','2036','2035')`)
    const claims = h.d1 ? createD1MediaCleanupReportStore(h.d1) : createPostgresMediaCleanupReportStore(h.pool!)
    const claimed = await claims.reserveReport({ reportId: 'report', action, generationId: null, adminId: 'original-admin', note: "原说明'😀", now: capturedAt })
    if (!('operation' in claimed)) throw new Error('Finish fixture reservation failed')
    let operation = claimed.operation
    if (action === 'remove') {
      const capture = h.d1 ? createD1MediaCleanupCaptureStore(h.d1) : createPostgresMediaCleanupCaptureStore(h.pool!)
      operation = (await capture.captureReport({ operationId: operation.id, sha256: 'hash', now: capturedAt })).operation
      if (refund) {
        const failure = h.d1 ? createD1GenerationFailureStore(h.d1) : createPostgresGenerationFailureStore(h.pool!)
        if (!await failure.fail({ generationId: 'source', code: 'content_removed', message: 'Removed', now: capturedAt })) {
          throw new Error('Finish fixture refund was not applied')
        }
      }
    }
    const report = await h.database.first<TakedownRow>("SELECT * FROM takedown_requests WHERE id='report'")
    if (!report) throw new Error('Finish fixture report is missing')
    return { ...h, operation, report }
  } catch (error) {
    await h.close()
    throw error
  }
}
