import { videoStartProof, videoStartSnapshot, assertVideoPrepare, frozenVideoPlan, assertSameVideoPlan, videoPlanFields, type VideoSubmissionStore } from '../../generations/video-submission-store'
import type { GenerationSubmissionRow } from '../../generations/submission-store'
import type { SceneFileRow } from '../../generations/scene-file-store'

// 本batch快照完整资格；批外Files读仅用于解析冻结字段，不授任何HTTP或INSERT权。
const eligible = `SELECT 1 FROM generations g JOIN users u ON u.id=g.user_id
  JOIN uploads p ON p.id=g.upload_id JOIN generation_submissions s ON s.generation_id=g.id AND s.stage='scene'
  JOIN generation_scene_files f ON f.generation_id=g.id WHERE g.id=? AND g.user_id=? AND s.plan_id=? AND s.request_id=?
  AND s.auth_identity=? AND s.continuation_body=? AND g.duration_seconds=? AND f.file_plan_id=? AND f.file_id=?
  AND f.remote_expires_at=? AND f.ready_checked_at=? AND f.remote_expires_at>? AND f.ready_checked_at<=?
  AND u.status='active' AND p.user_id=g.user_id AND p.write_state='ready' AND p.expired_at IS NULL
  AND g.provider='yir' AND g.status='processing' AND g.attempts=1 AND g.refunded=0 AND g.removed_at IS NULL AND g.expired_at IS NULL
  AND s.provider='yir' AND s.user_id=g.user_id AND s.phase='accepted' AND s.retired_at IS NULL
  AND s.request_id IS NOT NULL AND s.result_meta IS NOT NULL AND s.accepted_at IS NOT NULL
  AND g.provider_request_id=s.request_id AND g.provider_meta=s.result_meta AND g.started_at=s.accepted_at
  AND f.user_id=g.user_id AND f.scene_plan_id=s.plan_id AND f.scene_request_id=s.request_id AND f.auth_identity=s.auth_identity
  AND f.phase='ready' AND f.retired_at IS NULL AND f.ready_checked_at IS NOT NULL`
/** 成熟generation_start_guard仅在完整batch首空证明/末清理，绝不跨HTTP租借或使用账务guard。 */
export function createD1VideoSubmissionStore(db: D1Database): VideoSubmissionStore {
  return {
    readVideo(id) { return db.prepare("SELECT * FROM generation_submissions WHERE generation_id=? AND stage='video'").bind(id).first<GenerationSubmissionRow>() },
    /** 唯一prepared UPDATE才授权；原live scene和Files不写，不借初始start的NULL条件。 */
    async startPrepared(c) {
      const { expiry, cutoff } = videoStartProof(c)
      const file = await db.prepare('SELECT * FROM generation_scene_files WHERE generation_id=?').bind(c.generation_id).first<SceneFileRow>()
      const scene = await db.prepare("SELECT * FROM generation_submissions WHERE generation_id=? AND stage='scene'").bind(c.generation_id).first<GenerationSubmissionRow>()
      const video = await db.prepare("SELECT * FROM generation_submissions WHERE generation_id=? AND stage='video'").bind(c.generation_id).first<GenerationSubmissionRow>()
      const frozen = videoStartSnapshot(c, expiry, video, scene, file)
      if (!frozen || !file) return { kind: 'ineligible' }
      const { command: p, plan, duration } = frozen
      const identity = [p.generation_id,p.user_id,p.scene_plan_id,p.scene_request_id,p.auth_identity,p.expected_continuation_body,duration,
        p.file_plan_id,p.file_id,expiry,file.ready_checked_at,c.now,c.now,cutoff]
      // 同一UPDATE快照核旧字节/当前Files link/父资格，RETURNING零行绝不授HTTP权。
      const row = await db.prepare(`UPDATE generation_submissions SET phase='inflight',claim_token=?,updated_at=?
        WHERE ${videoPlanFields.map(field => `${field} IS ?`).join(' AND ')} AND phase='prepared' AND claim_token IS NULL AND retired_at IS NULL
        AND EXISTS (${eligible} AND g.created_at>=?)
        AND EXISTS (SELECT 1 FROM generation_scene_files WHERE generation_id=? AND video_plan_id=?) RETURNING *`)
        .bind(c.claim_token,c.now,...videoPlanFields.map(field => plan[field]),...identity,c.generation_id,c.plan_id).first<GenerationSubmissionRow>()
      return row ? { kind: 'started', row } : { kind: 'ineligible' }
    },
    async prepare(c) {
      assertVideoPrepare(c)
      const file = await db.prepare('SELECT * FROM generation_scene_files WHERE generation_id=?').bind(c.generation_id).first<SceneFileRow>()
      if (!file || file.phase !== 'ready' || file.file_plan_id !== c.file_plan_id || file.file_id !== c.file_id || file.retired_at !== null) return { kind: 'ineligible' }
      const { plan, duration } = frozenVideoPlan(c, file), values = videoPlanFields.map(field => plan[field])
      const identity = [c.generation_id,c.user_id,c.scene_plan_id,c.scene_request_id,c.auth_identity,c.expected_continuation_body,duration,
        c.file_plan_id,c.file_id,file.remote_expires_at,file.ready_checked_at,c.now,c.now]
      const results = await db.batch<GenerationSubmissionRow>([
        db.prepare('INSERT INTO generation_start_guard(ok) SELECT 0 WHERE EXISTS (SELECT 1 FROM generation_start_guard)'),
        db.prepare(`INSERT INTO generation_submissions(${videoPlanFields.join(',')},created_at,updated_at)
          SELECT ${values.map(() => '?').join(',')},?,? WHERE EXISTS (${eligible})
          AND EXISTS (SELECT 1 FROM generation_scene_files WHERE generation_id=? AND video_plan_id IS NULL)
          AND NOT EXISTS (SELECT 1 FROM generation_submissions WHERE generation_id=? AND stage='video') RETURNING *`)
          .bind(...values,c.now,c.now,...identity,c.generation_id,c.generation_id),
        db.prepare('INSERT INTO generation_start_guard(ok) SELECT 1 WHERE changes()=1'),
        db.prepare(`UPDATE generation_scene_files SET video_plan_id=?,updated_at=? WHERE generation_id=? AND video_plan_id IS NULL
          AND EXISTS (SELECT 1 FROM generation_start_guard) AND EXISTS (${eligible})`).bind(c.plan_id,c.now,c.generation_id,...identity),
        // UPDATE零行必须在DB内部失败整退，禁止批后JS抛错留下孤立prepared计划。
        db.prepare(`INSERT INTO generation_start_guard(ok) SELECT CASE WHEN EXISTS (SELECT 1 FROM generation_start_guard)
          THEN changes()=1 ELSE changes()=0 END`),
        db.prepare('DELETE FROM generation_start_guard'),
        db.prepare(`SELECT v.* FROM generation_submissions v JOIN generation_scene_files f ON f.generation_id=v.generation_id
          WHERE v.generation_id=? AND v.stage='video' AND v.retired_at IS NULL AND f.video_plan_id=v.plan_id AND EXISTS (${eligible})`)
          .bind(c.generation_id,...identity),
      ])
      const row = results[6].results[0]
      if (!row) return { kind: 'ineligible' }
      assertSameVideoPlan(row, plan)
      return { kind: results[1].results.length ? 'prepared' : 'existing', row }
    },
  }
}
