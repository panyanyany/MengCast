import { expect } from 'vitest'
import type { MediaCleanupTargetRow } from '../../src/server/media-cleanup-store'
import { createD1MediaRetentionOutputStore } from '../../src/server/platform/database/d1-media-retention-output-store'
import { createPostgresMediaRetentionOutputStore } from '../../src/server/platform/database/postgres-media-retention-output-store'
import type { BusinessBackend } from './business-harness'
import { setupMediaRetentionOutputFixture } from './media-retention-output-fixture'
import { reserveRetentionInheritanceReport, retentionInheritanceCaptureNow } from './media-retention-inheritance-fixture'
import { assertRetentionRaceSnapshot, type RetentionRaceSnapshot } from './media-retention-race-support'

type Fixture = Awaited<ReturnType<typeof setupMediaRetentionOutputInheritanceFixture>>

/** 预知来源决定未来B完整目标；A已expired但未removed，B仍按原live分类捕获。 */
export function expectedRetentionOutputInheritedTargets(): MediaCleanupTargetRow[] {
  return [
    { operation_id: 'report:retention-inheritance', kind: 'generation', target_id: 'source', user_id: 'owner',
      r2_key: 'outputs/owner/source.mp4', poster_key: 'outputs/owner/source-share.jpg',
      refund_required: 0, notify_owner: 1, captured_live: 1 },
    { operation_id: 'report:retention-inheritance', kind: 'upload', target_id: 'upload', user_id: 'owner',
      r2_key: "uploads/owner/旧'原图😀", poster_key: null, refund_required: 0, notify_owner: 0, captured_live: 1 },
  ]
}

/** 只构造未来capture期望；调用方显式指定实际应改的已知ID，支持来源删除或历史指针变体。 */
export function expectedRetentionOutputCapture(f: Pick<Fixture, 'operation' | 'captureCommand' | 'ids'>,
  before: RetentionRaceSnapshot, targets: MediaCleanupTargetRow[],
  changed: { uploadIds: readonly string[]; generationIds: readonly string[] } = {
    uploadIds: [f.ids.upload], generationIds: [f.ids.generation],
  }): RetentionRaceSnapshot {
  const { now, sha256 } = f.captureCommand
  return { ...before,
    media_cleanup_operations: before.media_cleanup_operations.map(row => row.id === f.operation.id
      ? { ...f.operation, status: 'prepared', prepared_at: now } : row),
    media_cleanup_targets: [...before.media_cleanup_targets, ...targets.map(row => ({ ...row }))],
    uploads: before.uploads.map(row => changed.uploadIds.includes(String(row.id)) ? { ...row, expired_at: now } : row),
    generations: before.generations.map(row => changed.generationIds.includes(String(row.id))
      ? { ...row, removed_at: now, updated_at: now } : row),
    blocked_media: sha256 === null ? before.blocked_media : [...before.blocked_media,
      { sha256, takedown_id: f.operation.report_id, created_at: now }],
  }
}

/** 实际A认领成片后实际B reserve；不调用capture或未来物理执行器。 */
export async function setupMediaRetentionOutputInheritanceFixture(backend: BusinessBackend, sourceHash: string | null = null) {
  const f = await setupMediaRetentionOutputFixture(backend, sourceHash)
  try {
    const retention = f.h.d1 ? createD1MediaRetentionOutputStore(f.h.d1)
      : createPostgresMediaRetentionOutputStore(f.h.pool!)
    expect(await retention.claimOutput(f.command)).toEqual({ kind: 'prepared', ...f.plan })
    await assertRetentionRaceSnapshot(f, f.expectedClaim, Object.values(f.keys))
    // 原upload尚未过期，B冻结的上传资格必须为NULL到期时间，而非借用上传A的分类。
    const upload = { id: f.ids.upload, userId: f.ids.owner, key: f.keys.upload, hash: sourceHash }
    const reserved = await reserveRetentionInheritanceReport(f, upload, f.expectedClaim, null)
    await assertRetentionRaceSnapshot(f, reserved.expectedBefore, Object.values(f.keys))
    return { ...f, ...reserved, seedBefore: f.before, before: reserved.expectedBefore,
      donor: f.plan, claimCommand: f.command,
      native: { ...f.native, retention, reports: reserved.reports },
      captureCommand: { operationId: reserved.operation.id, sha256: sourceHash, now: retentionInheritanceCaptureNow },
      captureNow: retentionInheritanceCaptureNow,
    }
  } catch (error) {
    await f.h.close()
    throw error
  }
}
