import type { MediaCleanupOperationRow, MediaCleanupTargetRow } from '../../src/server/media-cleanup-store'
import type { RetentionOutputCommand } from '../../src/server/media-retention-store'
import type { BusinessBackend } from './business-harness'
import { setupMediaRetentionFixture } from './media-retention-fixture'
import { assertRetentionRaceSnapshot, type RetentionRaceSnapshot } from './media-retention-race-support'

/** 独立完整字面计划，只表达未来首次认领期望，不实现或调用store。 */
export function expectedRetentionOutputPlan(source: {
  id: string; userId: string; outputKey: string; posterKey: string | null; uploadId: string; hash: string | null
}, now: string) {
  const operation: MediaCleanupOperationRow = {
    id: `retention_output:${source.id}`, kind: 'retention_output', status: 'prepared',
    created_at: now, prepared_at: now, completed_at: null, last_attempt_at: null,
    source_id: source.id, source_user_id: source.userId, source_r2_key: source.outputKey,
    source_upload_id: source.uploadId, source_sha256: source.hash, source_upload_expired_at: null,
    sha256: null, report_id: null, action: null, admin_id: null, resolution_note: null,
  }
  const targets: MediaCleanupTargetRow[] = [{ operation_id: operation.id, kind: 'generation',
    target_id: source.id, user_id: source.userId, r2_key: source.outputKey, poster_key: source.posterKey,
    refund_required: 0, notify_owner: 0, captured_live: 1 }]
  return { operation, targets }
}

/** 只列允许变化：来源先失效但双指针/share仍在，金融、隔离和其它十七表不改。 */
export function withRetentionOutputClaim(before: RetentionRaceSnapshot,
  plan: ReturnType<typeof expectedRetentionOutputPlan>): RetentionRaceSnapshot {
  return { ...before,
    generations: before.generations.map(row => row.id === plan.operation.source_id
      ? { ...row, expired_at: plan.operation.created_at, updated_at: plan.operation.created_at } : row),
    media_cleanup_operations: [...before.media_cleanup_operations, { ...plan.operation }],
    media_cleanup_targets: [...before.media_cleanup_targets, ...plan.targets.map(row => ({ ...row }))],
  }
}

/** 复用真实账务、完成及分享种子；hash仅为认领前明确历史，绝不创建未来计划。 */
export async function setupMediaRetentionOutputFixture(backend: BusinessBackend, sourceHash: string | null = null) {
  const f = await setupMediaRetentionFixture(backend)
  try {
    let before = f.before
    if (sourceHash !== null) {
      const p = f.h.d1 ? '?' : '$1'
      await f.h.database.execute(`UPDATE uploads SET sha256=${p} WHERE id=${f.h.d1 ? '?' : '$2'}`,
        [sourceHash, f.ids.upload])
      before = { ...before, uploads: before.uploads.map(row => row.id === f.ids.upload
        ? { ...row, sha256: sourceHash } : row) }
    }
    const source = { id: 'source', userId: 'owner', outputKey: 'outputs/owner/source.mp4',
      posterKey: 'outputs/owner/source-share.jpg', uploadId: 'upload', hash: sourceHash }
    const command: RetentionOutputCommand = { generationId: source.id, eligibleBefore: f.outputBefore, now: f.now }
    const plan = expectedRetentionOutputPlan(source, command.now)
    await assertRetentionRaceSnapshot(f, before, Object.values(f.keys))
    return { ...f, before, source, command, plan, expectedClaim: withRetentionOutputClaim(before, plan) }
  } catch (error) {
    await f.h.close()
    throw error
  }
}
