import { expect } from 'vitest'
import type { MediaCleanupOperationRow, MediaCleanupReportClaimCommand, MediaCleanupTargetRow } from '../../src/server/media-cleanup-store'
import type { TakedownRow } from '../../src/server/types'
import { createD1MediaRetentionUploadStore } from '../../src/server/platform/database/d1-media-retention-upload-store'
import { createPostgresMediaRetentionUploadStore } from '../../src/server/platform/database/postgres-media-retention-upload-store'
import { createD1MediaCleanupReportStore } from '../../src/server/platform/database/d1-media-cleanup-report-store'
import { createPostgresMediaCleanupReportStore } from '../../src/server/platform/database/postgres-media-cleanup-report-store'
import type { BusinessBackend } from './business-harness'
import { setupMediaRetentionFixture } from './media-retention-fixture'
import { assertRetentionRaceSnapshot, expectedRetentionClaim, withRetentionClaim,
  type RetentionRaceSnapshot } from './media-retention-race-support'

export const retentionInheritanceReportNow = '2035-02-11T00:00:00.000Z'
export const retentionInheritanceCaptureNow = '2035-02-12T00:00:00.000Z'

/** 仅构造后继B的字面目标期望，不调用或模拟尚未实现的跨类型capture。 */
export function expectedRetentionInheritedTargets(sourceKey = "uploads/owner/旧'原图😀"): MediaCleanupTargetRow[] {
  return [
    { operation_id: 'report:retention-inheritance', kind: 'generation', target_id: 'source',
      user_id: 'owner', r2_key: 'outputs/owner/source.mp4', poster_key: 'outputs/owner/source-share.jpg',
      refund_required: 0, notify_owner: 1, captured_live: 1 },
    { operation_id: 'report:retention-inheritance', kind: 'upload', target_id: 'upload',
      user_id: 'owner', r2_key: sourceKey, poster_key: null,
      refund_required: 0, notify_owner: 0, captured_live: 0 },
  ]
}

/** 复用报告字面值和真实reserve；调用方提供已知认领前或认领后完整期望。 */
export async function reserveRetentionInheritanceReport(f: Awaited<ReturnType<typeof setupMediaRetentionFixture>>,
  source: { id: string; userId: string; key: string; hash: string | null },
  beforeExpected: RetentionRaceSnapshot, expiredAt: string | null) {
  const p = (index: number) => f.h.d1 ? '?' : `$${index}`
  const reports = f.h.d1 ? createD1MediaCleanupReportStore(f.h.d1)
    : createPostgresMediaCleanupReportStore(f.h.pool!)
  const report: TakedownRow = {
    id: 'retention-inheritance', reporter_name: '举报人', reporter_email: 'reporter@example.com',
    reporter_user_id: null, content_ref: 'retention-source', generation_id: f.ids.generation,
    reason: 'copyright', details: '原图仍待物理清理', is_depicted: 0, status: 'open',
    due_at: '2035-02-13T00:00:00.000Z', resolved_at: null, resolved_by: null, resolution_note: null,
    locale: 'zh', reminder_stage: 0, created_at: retentionInheritanceReportNow,
  }
  const columns = Object.keys(report)
  await f.h.database.execute(`INSERT INTO takedown_requests(${columns.join(',')})
    VALUES (${columns.map((_, i) => p(i + 1)).join(',')})`, Object.values(report))
  const reserveCommand: MediaCleanupReportClaimCommand = {
    reportId: report.id, action: 'remove', generationId: null, adminId: 'frozen-retention-admin',
    note: "冻结说明\n保留'原键😀", now: retentionInheritanceReportNow,
  }
  const operation: MediaCleanupOperationRow = {
    id: 'report:retention-inheritance', kind: 'takedown', status: 'reserved',
    created_at: retentionInheritanceReportNow, source_id: f.ids.generation, report_id: report.id,
    action: 'remove', admin_id: 'frozen-retention-admin', resolution_note: "冻结说明\n保留'原键😀",
    source_upload_id: source.id, source_user_id: source.userId, source_r2_key: source.key,
    source_sha256: source.hash, source_upload_expired_at: expiredAt, sha256: source.hash,
    prepared_at: null, completed_at: null, last_attempt_at: null,
  }
  expect(await reports.reserveReport(reserveCommand)).toEqual({ kind: 'reserved', operation })
  const expectedBefore: RetentionRaceSnapshot = { ...beforeExpected,
    takedown_requests: [...beforeExpected.takedown_requests, { ...report }],
    media_cleanup_operations: [...beforeExpected.media_cleanup_operations, { ...operation }],
  }
  return { report, operation, reserveCommand, expectedBefore, reports }
}

/** 真实认领先失效，再真实reserve新举报；prepared仅表示物理责任尚未完成。 */
export async function setupMediaRetentionInheritanceFixture(backend: BusinessBackend,
  sourceHash: string | null = null, sourceKey?: string) {
  const f = await setupMediaRetentionFixture(backend)
  try {
    const p = (index: number) => f.h.d1 ? '?' : `$${index}`
    const keys = { ...f.keys, upload: sourceKey ?? f.keys.upload }
    if (sourceHash !== null || sourceKey !== undefined) {
      // 明确历史种子：认领前设置旧元数据，不声称合法writer会改不可变hash/key。
      await f.h.database.execute(`UPDATE uploads SET sha256=${p(1)},r2_key=${p(2)} WHERE id=${p(3)}`,
        [sourceHash, keys.upload, f.ids.upload])
      f.present.delete(f.keys.upload)
      f.present.add(keys.upload)
    }
    const source = { id: f.ids.upload, userId: f.ids.owner, key: keys.upload, hash: sourceHash }
    const seedBefore = await f.snapshot()
    const retention = f.h.d1 ? createD1MediaRetentionUploadStore(f.h.d1)
      : createPostgresMediaRetentionUploadStore(f.h.pool!)
    const claimCommand = { uploadId: source.id, eligibleBefore: f.uploadBefore, now: f.now }
    const donor = expectedRetentionClaim(source, f.now)
    expect(await retention.claimUpload(claimCommand)).toEqual({ kind: 'prepared', ...donor })
    const { report, operation, reserveCommand, expectedBefore, reports } = await reserveRetentionInheritanceReport(
      f, source, withRetentionClaim(seedBefore, donor), f.now)
    // 全十七表和两账户三账同时核验；对象Set保持在场，不伪称A执行器失败或完成。
    await assertRetentionRaceSnapshot(f, expectedBefore, Object.values(keys))
    const before = await f.snapshot()
    return { ...f, keys, source, seedBefore, before, expectedBefore, donor, operation, report,
      native: { ...f.native, retention, reports }, claimCommand, reserveCommand,
      captureCommand: { operationId: operation.id, sha256: sourceHash, now: retentionInheritanceCaptureNow },
      reportNow: retentionInheritanceReportNow, captureNow: retentionInheritanceCaptureNow,
    }
  } catch (error) {
    await f.h.close()
    throw error
  }
}
