import type { PoolClient } from 'pg'
import { videoStartProof, videoStartSnapshot, assertVideoPrepare, frozenVideoPlan, assertSameVideoPlan, videoPlanFields, type VideoSubmissionStore } from '../../generations/video-submission-store'
import type { GenerationSubmissionRow } from '../../generations/submission-store'
import type { SceneFileRow } from '../../generations/scene-file-store'
import type { RuntimeDatabase } from './contracts'
import { withPostgresTransaction } from './postgres-transactions'

// 全资格只在固定父锁齐后核验；不从批外历史行授付费或INSERT权限。
const eligible = `SELECT 1 FROM generations g JOIN users u ON u.id=g.user_id
  JOIN uploads p ON p.id=g.upload_id JOIN generation_submissions s ON s.generation_id=g.id AND s.stage='scene'
  JOIN generation_scene_files f ON f.generation_id=g.id WHERE g.id=$1 AND g.user_id=$2 AND s.plan_id=$3 AND s.request_id=$4
  AND s.auth_identity=$5 AND s.continuation_body=$6 AND g.duration_seconds=$7 AND f.file_plan_id=$8 AND f.file_id=$9
  AND f.remote_expires_at=$10 AND f.ready_checked_at=$11 AND f.remote_expires_at>$12 AND f.ready_checked_at<=$12
  AND u.status='active' AND p.user_id=g.user_id AND p.write_state='ready' AND p.expired_at IS NULL
  AND g.provider='yir' AND g.status='processing' AND g.attempts=1 AND g.refunded=0 AND g.removed_at IS NULL AND g.expired_at IS NULL
  AND s.provider='yir' AND s.user_id=g.user_id AND s.phase='accepted' AND s.retired_at IS NULL
  AND s.request_id IS NOT NULL AND s.result_meta IS NOT NULL AND s.accepted_at IS NOT NULL
  AND g.provider_request_id=s.request_id AND g.provider_meta=s.result_meta AND g.started_at=s.accepted_at
  AND f.user_id=g.user_id AND f.scene_plan_id=s.plan_id AND f.scene_request_id=s.request_id AND f.auth_identity=s.auth_identity
  AND f.phase='ready' AND f.retired_at IS NULL AND f.ready_checked_at IS NOT NULL`
/** 启动与准备共用同一父锁序，不将外部HTTP放在锁内。 */
async function lockVideoParent(db: RuntimeDatabase, id: string) {
  const located = await db.first<{ user_id: string; upload_id: string }>('SELECT user_id,upload_id FROM generations WHERE id=$1', [id])
  if (!located) return null
  await db.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [located.user_id])
  await db.query('SELECT id FROM uploads WHERE id=$1 FOR UPDATE', [located.upload_id])
  await db.query('SELECT id FROM generations WHERE id=$1 FOR UPDATE', [id])
  const submissions = await db.query<GenerationSubmissionRow>(
    'SELECT * FROM generation_submissions WHERE generation_id=$1 ORDER BY stage FOR UPDATE', [id])
  const file = await db.first<SceneFileRow>('SELECT * FROM generation_scene_files WHERE generation_id=$1 FOR UPDATE', [id])
  return { located, submissions, file }
}
/** owner→upload→generation→有序submission→Files；只冻结计划，事务内绝不调用HTTP。 */
export function createPostgresVideoSubmissionStore(pool: { connect(): Promise<PoolClient> }): VideoSubmissionStore {
  return {
    readVideo(id) { return withPostgresTransaction(pool, db => db.first<GenerationSubmissionRow>(
      "SELECT * FROM generation_submissions WHERE generation_id=$1 AND stage='video'", [id])) },
    /** prepared唯一UPDATE赢者授一次HTTP权；同token/inflight/unknown重放均无授权。 */
    async startPrepared(c) {
      const { expiry, cutoff } = videoStartProof(c)
      return withPostgresTransaction(pool, async db => {
        const locked = await lockVideoParent(db, c.generation_id)
        if (!locked) return { kind: 'ineligible' as const }
        const { submissions, file } = locked
        const frozen = videoStartSnapshot(c, expiry, submissions.find(row => row.stage === 'video') ?? null,
          submissions.find(row => row.stage === 'scene') ?? null, file)
        if (!frozen || !file) return { kind: 'ineligible' as const }
        const { command: p, duration } = frozen
        if (!await db.first(`${eligible} AND g.created_at>=$13`, [p.generation_id,p.user_id,p.scene_plan_id,p.scene_request_id,
          p.auth_identity,p.expected_continuation_body,duration,p.file_plan_id,p.file_id,expiry,file.ready_checked_at,c.now,cutoff])) return { kind: 'ineligible' as const }
        const row = await db.first<GenerationSubmissionRow>(`UPDATE generation_submissions SET phase='inflight',claim_token=$1,updated_at=$2
          WHERE generation_id=$3 AND stage='video' AND plan_id=$4 AND phase='prepared' AND claim_token IS NULL AND retired_at IS NULL RETURNING *`,
          [c.claim_token,c.now,c.generation_id,c.plan_id])
        return row ? { kind: 'started' as const, row } : { kind: 'ineligible' as const }
      })
    },
    async prepare(c) {
      assertVideoPrepare(c)
      return withPostgresTransaction(pool, async db => {
        const locked = await lockVideoParent(db, c.generation_id)
        if (!locked || locked.located.user_id !== c.user_id) return { kind: 'ineligible' as const }
        const { submissions, file } = locked
        if (!file || file.phase !== 'ready' || file.file_plan_id !== c.file_plan_id || file.file_id !== c.file_id || file.retired_at !== null) return { kind: 'ineligible' as const }
        const { plan, duration } = frozenVideoPlan(c, file)
        const identity = [c.generation_id,c.user_id,c.scene_plan_id,c.scene_request_id,c.auth_identity,c.expected_continuation_body,duration,
          c.file_plan_id,c.file_id,file.remote_expires_at,file.ready_checked_at,c.now]
        if (!await db.first(eligible, identity)) return { kind: 'ineligible' as const }
        const existing = submissions.find(row => row.stage === 'video')
        if (existing) {
          if (existing.retired_at !== null || file.video_plan_id !== existing.plan_id) return { kind: 'ineligible' as const }
          assertSameVideoPlan(existing, plan)
          return { kind: 'existing' as const, row: existing }
        }
        if (file.video_plan_id !== null) return { kind: 'ineligible' as const }
        const values = videoPlanFields.map(field => plan[field])
        const row = await db.first<GenerationSubmissionRow>(`INSERT INTO generation_submissions(${videoPlanFields.join(',')},created_at,updated_at)
          VALUES (${values.map((_,i) => `$${i+1}`).join(',')},$13,$13) RETURNING *`, [...values,c.now])
        if (!row) throw new Error('Prepared video submission is missing')
        // 第二写零行必须抛在同一事务内，禁止留下未链接的prepared责任。
        const linked = await db.first(`UPDATE generation_scene_files SET video_plan_id=$1,updated_at=$2
          WHERE generation_id=$3 AND video_plan_id IS NULL RETURNING generation_id`, [c.plan_id,c.now,c.generation_id])
        if (!linked) throw new Error('Prepared video file link is missing')
        return { kind: 'prepared' as const, row }
      })
    },
  }
}
