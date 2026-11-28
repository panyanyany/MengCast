import { assertApplicationCommand, type InitialSubmissionApplicationStore } from '../../generations/submission-application-store'

/** 每条语句都重新读取完整live资格，receipt事实不等于写回授权。 */
export function createD1SubmissionApplicationStore(db: D1Database): InitialSubmissionApplicationStore {
  return { async applyAccepted(command) {
    assertApplicationCommand(command)
    const identity = [command.generationId, command.stage, command.planId, command.claimToken]
    const accepted = `WITH accepted AS (
      SELECT g.id,s.request_id,s.result_meta,s.accepted_at FROM generation_submissions s
      JOIN generations g ON g.id=s.generation_id AND g.user_id=s.user_id AND g.provider=s.provider
      JOIN users u ON u.id=g.user_id AND u.status='active'
      JOIN uploads p ON p.id=g.upload_id AND p.user_id=g.user_id AND p.write_state='ready' AND p.expired_at IS NULL
      WHERE s.generation_id=? AND s.stage=? AND s.plan_id=? AND s.claim_token=?
        AND s.phase='accepted' AND s.retired_at IS NULL AND s.request_id IS NOT NULL AND s.result_meta IS NOT NULL AND s.accepted_at IS NOT NULL
        AND g.status='processing' AND g.attempts=1 AND g.refunded=0 AND g.removed_at IS NULL AND g.expired_at IS NULL
    )`
    const [written, existing] = await db.batch<{ id: string }>([
      db.prepare(`${accepted} UPDATE generations SET provider_request_id=(SELECT request_id FROM accepted),
        provider_meta=(SELECT result_meta FROM accepted),started_at=(SELECT accepted_at FROM accepted),updated_at=?
        WHERE id IN (SELECT id FROM accepted) AND provider_request_id IS NULL
          AND (started_at IS NULL OR started_at=(SELECT accepted_at FROM accepted)) RETURNING id`).bind(...identity, command.now),
      db.prepare(`${accepted} SELECT g.id FROM generations g JOIN accepted a ON a.id=g.id
        WHERE g.provider_request_id=a.request_id AND g.provider_meta=a.result_meta AND g.started_at=a.accepted_at`).bind(...identity),
    ])
    if (written.results.length) return { kind: 'applied' }
    return { kind: existing.results.length ? 'existing' : 'not_matched' }
  } }
}
