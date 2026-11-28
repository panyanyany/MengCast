import { expect } from 'vitest'
import { ledgerStatements } from '../../src/server/credits'
import { createD1MediaRetentionUploadStore } from '../../src/server/platform/database/d1-media-retention-upload-store'
import { createD1MediaCleanupReportStore } from '../../src/server/platform/database/d1-media-cleanup-report-store'
import { recoverySeedSnapshot, recoveryDigest } from './takedown-recovery-seed'

export const inheritanceIds = { owner: 'inherit-owner', other: 'inherit-other', source: 'inherit-source',
  upload: 'inherit-upload', otherUpload: 'inherit-other-upload', isolated: 'inherit-isolated',
  report: 'inherit-report', admin: 'inherit-frozen-admin' }
export const inheritanceKeys = { upload: "inherit/旧'原图😀", output: 'inherit/output', poster: 'inherit/poster',
  isolatedUpload: 'inherit/isolated-upload', isolatedOutput: 'inherit/isolated-output', isolatedPoster: 'inherit/isolated-poster' }
export const inheritanceNote = "冻结说明\n保留'原键😀"
const old = '2035-01-01T00:00:00.000Z'
export const inheritanceClaimNow = '2035-02-10T00:00:00.000Z'
const reportNow = '2035-02-11T00:00:00.000Z'

/** 独立旧成功历史与真实账务，实际Aclaim/Breserve；绝不在赛前capture。 */
export async function seedRetentionInheritance(env: Env, known: boolean) {
  const id = inheritanceIds, keys = inheritanceKeys, hash = known ? recoveryDigest : null
  await env.DB.batch([
    env.DB.prepare('INSERT INTO users(id,email,locale,created_at) VALUES (?,?,?,?),(?,?,?,?)')
      .bind(id.owner, 'inherit-owner@example.test', 'en', old, id.other, 'inherit-other@example.test', 'zh', old),
    env.DB.prepare(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,sha256,created_at,write_state)
      VALUES (?,?,?,'image/png',3,?,?,'ready'),(?,?,?,'image/png',8,'isolated-hash',?,'ready')`)
      .bind(id.upload, id.owner, keys.upload, hash, old, id.otherUpload, id.other, keys.isolatedUpload, old),
    // 明确信任的旧succeeded成片，不冒充真实服务商生成或待退款任务。
    env.DB.prepare(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,
      upload_id,provider,status,output_r2_key,share_poster_key,completed_at,created_at,updated_at)
      VALUES (?,?,'default','short',5,10,?,'mock','succeeded',?,?,?,?,?),
      (?,?,'default','short',5,0,?,'mock','succeeded',?,?,?,?,?)`)
      .bind(id.source, id.owner, id.upload, keys.output, keys.poster, old, old, old,
        id.isolated, id.other, id.otherUpload, keys.isolatedOutput, keys.isolatedPoster, old, old, old),
    ...ledgerStatements(env.DB, { userId: id.owner, delta: 20, reason: 'purchase', idempotencyKey: 'inherit:grant' }, old),
    ...ledgerStatements(env.DB, { userId: id.owner, delta: -10, reason: 'generation',
      refId: id.source, idempotencyKey: `generation:${id.source}` }, old),
    ...ledgerStatements(env.DB, { userId: id.other, delta: 10, reason: 'purchase', idempotencyKey: 'inherit:other-grant' }, old),
    env.DB.prepare(`INSERT INTO takedown_requests(id,reporter_name,reporter_email,content_ref,generation_id,
      reason,due_at,created_at) VALUES (?,'举报人','inherit-reporter@example.test','ref',?,'copyright',?,?)`)
      .bind(id.report, id.source, '2099-01-01T00:00:00.000Z', reportNow),
  ])
  for (const [name, key] of Object.entries(keys)) await env.MEDIA.put(key, name === 'upload' ? 'abc' : name)
  const seeded = await recoverySeedSnapshot(env)
  const donorOperation = { id: `retention_upload:${id.upload}`, kind: 'retention_upload', status: 'prepared',
    created_at: inheritanceClaimNow, prepared_at: inheritanceClaimNow, completed_at: null, last_attempt_at: null,
    source_id: null, report_id: null, action: null, admin_id: null, resolution_note: null,
    source_upload_id: id.upload, source_user_id: id.owner, source_r2_key: keys.upload,
    source_sha256: hash, source_upload_expired_at: null, sha256: null }
  const donorTarget = { operation_id: donorOperation.id, kind: 'upload', target_id: id.upload, user_id: id.owner,
    r2_key: keys.upload, poster_key: null, refund_required: 0, notify_owner: 0, captured_live: 1 }
  expect(await createD1MediaRetentionUploadStore(env.DB).claimUpload({ uploadId: id.upload,
    eligibleBefore: '2035-02-03T00:00:00.000Z', now: inheritanceClaimNow }))
    .toEqual({ kind: 'prepared', operation: donorOperation, targets: [donorTarget] })
  const operation = { id: `report:${id.report}`, kind: 'takedown', status: 'reserved', created_at: reportNow,
    prepared_at: null, completed_at: null, last_attempt_at: null, source_id: id.source, report_id: id.report,
    action: 'remove', admin_id: id.admin, resolution_note: inheritanceNote, source_upload_id: id.upload,
    source_user_id: id.owner, source_r2_key: keys.upload, source_sha256: hash,
    source_upload_expired_at: inheritanceClaimNow, sha256: hash }
  expect(await createD1MediaCleanupReportStore(env.DB).reserveReport({ reportId: id.report, action: 'remove',
    generationId: null, adminId: id.admin, note: inheritanceNote, now: reportNow }))
    .toEqual({ kind: 'reserved', operation })
  const before: Awaited<ReturnType<typeof recoverySeedSnapshot>> = { ...seeded,
    uploads: seeded.uploads.map(row => row.id === id.upload ? { ...row, expired_at: inheritanceClaimNow } : row),
    media_cleanup_operations: [donorOperation, operation], media_cleanup_targets: [donorTarget] }
  const snapshot = () => recoverySeedSnapshot(env)
  return { before, snapshot, operation, hash }
}
