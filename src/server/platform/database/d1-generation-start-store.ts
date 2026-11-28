import type { GenerationSubmissionRow, InitialSubmissionStartStore } from '../../generations/submission-store'

// 资格与初次准入一致；已尝试或旧processing不能再取得付费HTTP资格。
const live = `SELECT 1 FROM generations g JOIN users u ON u.id=g.user_id
  JOIN uploads p ON p.id=g.upload_id WHERE g.id=? AND u.status='active'
  AND p.user_id=g.user_id AND p.write_state='ready' AND p.expired_at IS NULL
  AND g.status='queued' AND g.attempts=0 AND g.refunded=0 AND g.removed_at IS NULL
  AND g.expired_at IS NULL AND g.provider_request_id IS NULL
  AND g.user_id=generation_submissions.user_id AND g.provider=generation_submissions.provider`

/** 批内changes链证明两项写入全或无；断言失败保留原driver错误。 */
export function createD1GenerationStartStore(db: D1Database): InitialSubmissionStartStore {
  return { async startPrepared(command) {
    if (!['single', 'scene'].includes(command.stage)) throw new Error('Invalid initial submission stage')
    const results = await db.batch<GenerationSubmissionRow>([
      // 禁止用清空掩盖历史残留；本次没有资格时仍只允许空证明通过。
      db.prepare('INSERT INTO generation_start_guard(ok) SELECT 0 WHERE EXISTS (SELECT 1 FROM generation_start_guard)'),
      db.prepare(`UPDATE generation_submissions SET phase='inflight',claim_token=?,updated_at=?
        WHERE generation_id=? AND stage=? AND plan_id=? AND phase='prepared' AND retired_at IS NULL
        AND EXISTS (${live}) RETURNING *`)
        .bind(command.claim_token, command.now, command.generation_id, command.stage, command.plan_id, command.generation_id),
      db.prepare('INSERT INTO generation_start_guard(ok) SELECT 1 WHERE changes()=1'),
      db.prepare(`UPDATE generations SET status='processing',attempts=1,updated_at=?
        WHERE id=? AND status='queued' AND attempts=0 AND refunded=0 AND removed_at IS NULL
        AND expired_at IS NULL AND provider_request_id IS NULL
        AND EXISTS (SELECT 1 FROM generation_start_guard)`)
        .bind(command.now, command.generation_id),
      // 必须紧邻generation UPDATE；第二写零行不可在JS批后才发现。
      db.prepare(`INSERT INTO generation_start_guard(ok) SELECT CASE
        WHEN EXISTS (SELECT 1 FROM generation_start_guard) THEN changes()=1 ELSE changes()=0 END`),
      db.prepare('DELETE FROM generation_start_guard'),
    ])
    return results[1].results.length ? { kind: 'started', row: results[1].results[0] } : { kind: 'ineligible' }
  } }
}
