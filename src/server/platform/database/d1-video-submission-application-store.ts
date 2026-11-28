import { assertVideoApplication, type VideoSubmissionApplicationStore } from '../../generations/video-submission-application-store'

/** 事实资格不依赖Files尚未自然到期；付费已接受后仍需保存并应用可查询video身份。 */
const accepted = `WITH accepted AS (
  SELECT g.id,v.request_id,v.result_meta,v.accepted_at,s.request_id AS scene_request_id,
    s.result_meta AS scene_result_meta,s.accepted_at AS scene_accepted_at
  FROM generation_submissions v JOIN generation_submissions s ON s.generation_id=v.generation_id AND s.stage='scene'
  JOIN generations g ON g.id=v.generation_id AND g.user_id=v.user_id AND g.provider='yir'
  JOIN users u ON u.id=g.user_id AND u.status='active'
  JOIN uploads p ON p.id=g.upload_id AND p.user_id=g.user_id AND p.write_state='ready' AND p.expired_at IS NULL
  JOIN generation_scene_files f ON f.generation_id=g.id
  WHERE v.generation_id=? AND v.stage='video' AND v.plan_id=? AND v.claim_token=?
  AND v.provider='yir' AND v.phase='accepted' AND v.retired_at IS NULL AND v.scene_cost_cents IS NOT NULL
  AND v.request_id IS NOT NULL AND v.result_meta IS NOT NULL AND v.accepted_at IS NOT NULL
  AND s.user_id=g.user_id AND s.provider='yir' AND s.phase='accepted' AND s.retired_at IS NULL
  AND s.request_id IS NOT NULL AND s.result_meta IS NOT NULL AND s.accepted_at IS NOT NULL AND v.request_id<>s.request_id
  AND f.user_id=g.user_id AND f.phase='ready' AND f.retired_at IS NULL AND f.file_id IS NOT NULL
  AND f.scene_plan_id=s.plan_id AND f.scene_request_id=s.request_id AND f.video_plan_id=v.plan_id
  AND f.auth_identity=s.auth_identity AND v.auth_identity=s.auth_identity
  AND g.status='processing' AND g.attempts=1 AND g.refunded=0 AND g.removed_at IS NULL AND g.expired_at IS NULL
)`
/** 每条原生语句重核完整父链；唯一scene事实CAS才能切换到本video事实。 */
export function createD1VideoSubmissionApplicationStore(db: D1Database): VideoSubmissionApplicationStore {
  return { async applyAccepted(c) {
    assertVideoApplication(c)
    const identity = [c.generationId,c.planId,c.claimToken]
    const [written, existing] = await db.batch<{ id: string }>([
      db.prepare(`${accepted} UPDATE generations SET provider_request_id=(SELECT request_id FROM accepted),
        provider_meta=(SELECT result_meta FROM accepted),started_at=(SELECT accepted_at FROM accepted),updated_at=?
        WHERE id IN (SELECT id FROM accepted) AND provider_request_id=(SELECT scene_request_id FROM accepted)
        AND provider_meta=(SELECT scene_result_meta FROM accepted) AND started_at=(SELECT scene_accepted_at FROM accepted) RETURNING id`).bind(...identity,c.now),
      db.prepare(`${accepted} SELECT g.id FROM generations g JOIN accepted a ON a.id=g.id
        WHERE g.provider_request_id=a.request_id AND g.provider_meta=a.result_meta AND g.started_at=a.accepted_at`).bind(...identity),
    ])
    return { kind: written.results.length ? 'applied' : existing.results.length ? 'existing' : 'not_matched' }
  } }
}
