import { ledgerStatements } from '../../src/server/credits'
import { createD1MediaCleanupReportStore } from '../../src/server/platform/database/d1-media-cleanup-report-store'

export const recoveryIds = {
  owner: 'runtime-owner', other: 'runtime-other', admin: 'runtime-frozen-admin',
  upload: 'runtime-upload', isolatedUpload: 'runtime-isolated-upload',
  source: 'runtime-source', finished: 'runtime-finished', isolated: 'runtime-isolated',
  remove: 'runtime-remove', reject: 'runtime-reject',
} as const
export const recoveryKeys = {
  upload: 'runtime-recovery/upload', output: 'runtime-recovery/output', poster: 'runtime-recovery/poster',
  isolatedUpload: 'runtime-recovery/isolated-upload', isolatedOutput: 'runtime-recovery/isolated-output',
  isolatedPoster: 'runtime-recovery/isolated-poster',
} as const
export const recoveryNotes = { remove: '冻结移除说明', reject: '冻结驳回说明' } as const
export const recoveryDigest = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
const snapshotTables = [
  'users', 'orders', 'generations', 'uploads', 'credit_ledger', 'credit_grants', 'credit_allocations',
  'sessions', 'subscriptions', 'deleted_accounts', 'media_cleanup_operations', 'media_cleanup_targets',
  'blocked_media', 'takedown_requests', 'admin_audit', 'email_outbox', 'media_gc_state',
] as const

/** 薄观察只读真实D1全行；确定排序，不把实际状态反推成后继恢复期望。 */
export async function recoverySeedSnapshot(env: Env) {
  const entries = await Promise.all(snapshotTables.map(async table => {
    const rows = (await env.DB.prepare(`SELECT * FROM ${table}`).all<Record<string, unknown>>()).results
    rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
    return [table, rows] as const
  }))
  return Object.fromEntries(entries)
}

/** 当前真实时间的可信种子；账务只用原领域语句，持久计划只由原生认领产生。 */
export async function seedTakedownRecovery(env: Env) {
  const now = new Date().toISOString()
  const dueAt = new Date(Date.parse(now) + 365 * 86400_000).toISOString()
  const id = recoveryIds, key = recoveryKeys
  await env.DB.batch([
    env.DB.prepare('INSERT INTO users(id,email,locale,created_at) VALUES (?,?,?,?),(?,?,?,?)')
      .bind(id.owner, 'runtime-owner@example.test', 'en', now, id.other, 'runtime-other@example.test', 'zh', now),
    // 未知hash是可信旧上传历史；默认ready，不伪称当前上传writer会产生NULL摘要。
    env.DB.prepare(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,sha256,created_at,write_state)
      VALUES (?,?,?,'image/png',3,NULL,?,'ready'),(?,?,?,'image/png',8,'isolated-hash',?,'ready')`)
      .bind(id.upload, id.owner, key.upload, now, id.isolatedUpload, id.other, key.isolatedUpload, now),
    env.DB.prepare(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,
      upload_id,provider,status,output_r2_key,share_poster_key,completed_at,created_at,updated_at)
      VALUES (?,?,'default','short',5,10,?,'mock','queued',NULL,NULL,NULL,?,?),
      (?,?,'default','short',5,0,?,'mock','succeeded',?,?,?,?,?),
      (?,?,'default','short',5,0,?,'mock','succeeded',?,?,?,?,?)`)
      .bind(id.source, id.owner, id.upload, now, now,
        id.finished, id.owner, id.upload, key.output, key.poster, now, now, now,
        id.isolated, id.other, id.isolatedUpload, key.isolatedOutput, key.isolatedPoster, now, now, now),
    ...ledgerStatements(env.DB, { userId: id.owner, delta: 20, reason: 'purchase',
      idempotencyKey: 'runtime-recovery:grant' }, now),
    ...ledgerStatements(env.DB, { userId: id.owner, delta: -10, reason: 'generation',
      refId: id.source, idempotencyKey: `generation:${id.source}` }, now),
    env.DB.prepare(`INSERT INTO takedown_requests(id,reporter_name,reporter_email,content_ref,generation_id,
      reason,due_at,created_at) VALUES (?,'举报人','runtime-reporter@example.test','ref',?,'copyright',?,?),
      (?,'举报人','runtime-reporter@example.test','ref',NULL,'copyright',?,?)`)
      .bind(id.remove, id.source, dueAt, now, id.reject, dueAt, now),
  ])
  for (const [name, physicalKey] of Object.entries(key)) {
    await env.MEDIA.put(physicalKey, name === 'upload' ? 'abc' : name, { httpMetadata: { contentType: 'image/png' } })
  }
  const claims = createD1MediaCleanupReportStore(env.DB)
  for (const action of ['remove', 'reject'] as const) {
    const claim = await claims.reserveReport({ reportId: id[action], action, generationId: null,
      adminId: id.admin, note: recoveryNotes[action], now })
    if (claim.kind !== 'reserved') throw new Error(`Workers恢复种子认领失败: ${action}`)
  }
  return {
    now, dueAt,
    snapshot: () => recoverySeedSnapshot(env),
    /** 显式旧历史诊断；不提供产品删除举报入口，也不重选冻结来源。 */
    async removeReportHistory(reportId: string = id.remove) {
      await env.DB.prepare('DELETE FROM takedown_requests WHERE id=?').bind(reportId).run()
    },
  }
}
