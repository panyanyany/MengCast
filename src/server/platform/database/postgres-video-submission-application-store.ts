import type { PoolClient } from 'pg'
import { assertVideoApplication, type VideoSubmissionApplicationStore } from '../../generations/video-submission-application-store'
import { withPostgresTransaction } from './postgres-transactions'

type Accepted = { request_id: string; result_meta: string; accepted_at: string; scene_request_id: string;
  scene_result_meta: string; scene_accepted_at: string; live_request_id: string | null; live_meta: string | null; live_started_at: string | null }
/** 当前父锁齐后才核收据及本代Files链接；不以自然到期抹掉合法paid receipt。 */
const accepted = `SELECT v.request_id,v.result_meta,v.accepted_at,s.request_id AS scene_request_id,s.result_meta AS scene_result_meta,
  s.accepted_at AS scene_accepted_at,g.provider_request_id AS live_request_id,g.provider_meta AS live_meta,g.started_at AS live_started_at
  FROM generation_submissions v JOIN generation_submissions s ON s.generation_id=v.generation_id AND s.stage='scene'
  JOIN generations g ON g.id=v.generation_id AND g.user_id=v.user_id AND g.provider='yir'
  JOIN users u ON u.id=g.user_id AND u.status='active'
  JOIN uploads p ON p.id=g.upload_id AND p.user_id=g.user_id AND p.write_state='ready' AND p.expired_at IS NULL
  JOIN generation_scene_files f ON f.generation_id=g.id
  WHERE v.generation_id=$1 AND v.stage='video' AND v.plan_id=$2 AND v.claim_token=$3
  AND v.provider='yir' AND v.phase='accepted' AND v.retired_at IS NULL AND v.scene_cost_cents IS NOT NULL
  AND v.request_id IS NOT NULL AND v.result_meta IS NOT NULL AND v.accepted_at IS NOT NULL
  AND s.user_id=g.user_id AND s.provider='yir' AND s.phase='accepted' AND s.retired_at IS NULL
  AND s.request_id IS NOT NULL AND s.result_meta IS NOT NULL AND s.accepted_at IS NOT NULL AND v.request_id<>s.request_id
  AND f.user_id=g.user_id AND f.phase='ready' AND f.retired_at IS NULL AND f.file_id IS NOT NULL
  AND f.scene_plan_id=s.plan_id AND f.scene_request_id=s.request_id AND f.video_plan_id=v.plan_id
  AND f.auth_identity=s.auth_identity AND v.auth_identity=s.auth_identity
  AND g.status='processing' AND g.attempts=1 AND g.refunded=0 AND g.removed_at IS NULL AND g.expired_at IS NULL`
/** owner→upload→generation→按stage锁submission→Files；不能倒取锁或覆盖另一live request。 */
export function createPostgresVideoSubmissionApplicationStore(pool: { connect(): Promise<PoolClient> }): VideoSubmissionApplicationStore {
  return { async applyAccepted(c) {
    assertVideoApplication(c)
    return withPostgresTransaction(pool, async db => {
      const located = await db.first<{ user_id: string; upload_id: string }>('SELECT user_id,upload_id FROM generations WHERE id=$1', [c.generationId])
      if (!located) return { kind: 'not_matched' as const }
      await db.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [located.user_id])
      await db.query('SELECT id FROM uploads WHERE id=$1 FOR UPDATE', [located.upload_id])
      await db.query('SELECT id FROM generations WHERE id=$1 FOR UPDATE', [c.generationId])
      await db.query('SELECT plan_id FROM generation_submissions WHERE generation_id=$1 ORDER BY stage FOR UPDATE', [c.generationId])
      await db.query('SELECT generation_id FROM generation_scene_files WHERE generation_id=$1 FOR UPDATE', [c.generationId])
      const row = await db.first<Accepted>(accepted, [c.generationId,c.planId,c.claimToken])
      if (!row) return { kind: 'not_matched' as const }
      if (row.live_request_id === row.request_id && row.live_meta === row.result_meta && row.live_started_at === row.accepted_at) return { kind: 'existing' as const }
      if (row.live_request_id !== row.scene_request_id || row.live_meta !== row.scene_result_meta || row.live_started_at !== row.scene_accepted_at) return { kind: 'not_matched' as const }
      const written = await db.first(`UPDATE generations SET provider_request_id=$1,provider_meta=$2,started_at=$3,updated_at=$4
        WHERE id=$5 AND provider_request_id=$6 AND provider_meta=$7 AND started_at=$8 RETURNING id`,
        [row.request_id,row.result_meta,row.accepted_at,c.now,c.generationId,row.scene_request_id,row.scene_result_meta,row.scene_accepted_at])
      if (!written) throw new Error('Video application state invariant failed')
      return { kind: 'applied' as const }
    })
  } }
}
