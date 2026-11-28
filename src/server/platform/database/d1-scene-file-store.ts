import { assertSceneFileTransfer, sceneFileReadyExpiry, SceneFileExpiryConflict, assertSceneFileReceipt, SceneFileReceiptConflict, assertSceneFileClaim, assertSceneFilePlan, assertSameSceneFilePlan, sceneFilePlanFields, SceneFilePlanConflict,
  type SceneFileRow, type SceneFileStore } from '../../generations/scene-file-store'

// 所有权、scene收据和冻结配置在同一batch内授权，不使用批外旧读放行。
const eligible = `SELECT 1 FROM generations g JOIN users u ON u.id=g.user_id
  JOIN uploads p ON p.id=g.upload_id JOIN generation_submissions s ON s.generation_id=g.id AND s.stage='scene'
  WHERE g.id=? AND g.user_id=? AND s.plan_id=? AND s.request_id=? AND s.auth_identity=? AND s.continuation_body=?
  AND g.duration_seconds=? AND u.status='active' AND p.user_id=g.user_id AND p.write_state='ready' AND p.expired_at IS NULL
  AND g.provider='yir' AND g.status='processing' AND g.attempts=1 AND g.refunded=0 AND g.removed_at IS NULL AND g.expired_at IS NULL
  AND s.provider='yir' AND s.user_id=g.user_id AND s.phase='accepted' AND s.retired_at IS NULL
  AND s.request_id IS NOT NULL AND s.result_meta IS NOT NULL AND s.accepted_at IS NOT NULL
  AND g.provider_request_id=s.request_id AND g.provider_meta=s.result_meta AND g.started_at=s.accepted_at`

/** Files只准备冻结责任；不领取注册token、不改变生成状态或账务。 */
export function createD1SceneFileStore(db: D1Database): SceneFileStore {
  return {
    read(id) { return db.prepare('SELECT * FROM generation_scene_files WHERE generation_id=?').bind(id).first<SceneFileRow>() },
    /** 旧读仅解析冻结字段；最终单条SELECT同时核当前Files责任和完整父链，不写或续租。 */
    async authorizeTransfer(c) {
      assertSceneFileTransfer(c)
      const row = await db.prepare(`SELECT f.*,s.continuation_body AS frozen_continuation FROM generation_scene_files f
        JOIN generation_submissions s ON s.generation_id=f.generation_id AND s.stage='scene'
        WHERE f.generation_id=?`).bind(c.generation_id).first<SceneFileRow & { frozen_continuation: string | null }>()
      if (!row || row.phase !== 'registered' || row.retired_at !== null || row.file_plan_id !== c.file_plan_id
        || row.auth_identity !== c.auth_identity || row.claim_token !== c.claim_token || row.file_id !== c.file_id
        || row.frozen_continuation === null) return { kind: 'ineligible' }
      const duration = assertSceneFilePlan({ ...row, expected_continuation_body: row.frozen_continuation, now: c.now })
      const current = await db.prepare(`SELECT f.* FROM generation_scene_files f WHERE
        ${sceneFilePlanFields.map(field => `f.${field}=?`).join(' AND ')}
        AND f.phase='registered' AND f.retired_at IS NULL AND f.claim_token=? AND f.file_id=?
        AND (f.remote_expires_at IS NULL OR f.remote_expires_at>?) AND EXISTS (${eligible})`)
        .bind(...sceneFilePlanFields.map(field => row[field]), c.claim_token, c.file_id, c.now,
          c.generation_id, row.user_id, row.scene_plan_id, row.scene_request_id, c.auth_identity, row.frozen_continuation, duration).first<SceneFileRow>()
      return current ? { kind: 'authorized', row: current } : { kind: 'ineligible' }
    },
    /** ready证明必须当前父资格仍有效；旧ready重投不更新checked或延长expiry。 */
    async recordReady(c) {
      const expiry = sceneFileReadyExpiry(c)
      const row = await db.prepare(`SELECT f.*,s.continuation_body AS frozen_continuation FROM generation_scene_files f
        JOIN generation_submissions s ON s.generation_id=f.generation_id AND s.stage='scene'
        WHERE f.generation_id=?`).bind(c.generation_id).first<SceneFileRow & { frozen_continuation: string | null }>()
      if (!row || row.file_plan_id !== c.file_plan_id || row.auth_identity !== c.auth_identity || row.claim_token !== c.claim_token
        || row.file_id !== c.file_id || !['registered','ready'].includes(row.phase) || row.retired_at !== null
        || row.frozen_continuation === null) return { kind: 'ineligible' }
      const duration = assertSceneFilePlan({ ...row, expected_continuation_body: row.frozen_continuation, now: c.now })
      const parent = [c.generation_id, row.user_id, row.scene_plan_id, row.scene_request_id, c.auth_identity, row.frozen_continuation, duration]
      const identity = [c.generation_id, c.file_plan_id, c.auth_identity, c.claim_token, c.file_id]
      const [written, live, selected] = await db.batch<SceneFileRow>([
        db.prepare(`UPDATE generation_scene_files SET phase='ready',remote_expires_at=?,ready_checked_at=?,updated_at=?
          WHERE generation_id=? AND file_plan_id=? AND auth_identity=? AND claim_token=? AND file_id=?
          AND phase='registered' AND retired_at IS NULL AND (remote_expires_at IS NULL OR remote_expires_at=?)
          AND EXISTS (${eligible}) RETURNING *`).bind(expiry, c.checked_at, c.now, ...identity, expiry, ...parent),
        db.prepare(eligible).bind(...parent),
        db.prepare(`SELECT * FROM generation_scene_files WHERE generation_id=? AND file_plan_id=? AND auth_identity=?
          AND claim_token=? AND file_id=?`).bind(...identity),
      ])
      if (written.results.length) return { kind: 'recorded', row: written.results[0] }
      const current = selected.results[0]
      if (!live.results.length || !current || current.retired_at !== null || !['registered','ready'].includes(current.phase)) return { kind: 'ineligible' }
      if (current.remote_expires_at !== null && current.remote_expires_at !== expiry) throw new SceneFileExpiryConflict()
      if (current.phase === 'ready') return { kind: 'existing', row: current }
      return { kind: 'ineligible' }
    },
    /** 远端事实独立于父资格；退休不重填metadata，invalid仅补ID不复活phase。 */
    async recordReceipt(c) {
      assertSceneFileReceipt(c)
      const identity = [c.generation_id, c.file_plan_id, c.auth_identity, c.claim_token]
      const [written, selected] = await db.batch<SceneFileRow>([
        db.prepare(`UPDATE generation_scene_files SET file_id=?,updated_at=?,
          phase=CASE WHEN phase='invalid' THEN phase ELSE 'registered' END
          WHERE generation_id=? AND file_plan_id=? AND auth_identity=? AND claim_token=?
            AND (phase IN ('registering','unknown') OR (phase='invalid' AND file_id IS NULL)) RETURNING *`)
          .bind(c.file_id, c.now, ...identity),
        db.prepare(`SELECT * FROM generation_scene_files WHERE generation_id=? AND file_plan_id=? AND auth_identity=? AND claim_token=?`).bind(...identity),
      ])
      if (written.results.length) return { kind: 'recorded' }
      const row = selected.results[0]
      if (!row || row.file_id === null) return { kind: 'not_matched' }
      if (row.file_id !== c.file_id) throw new SceneFileReceiptConflict()
      return { kind: 'existing' }
    },
    /** unknown仅记录本次注册未确认；绝不回prepared或覆盖已知file收据。 */
    async markUnknown(c) {
      assertSceneFileClaim(c)
      const identity = [c.generation_id, c.file_plan_id, c.auth_identity, c.claim_token]
      const [written, selected] = await db.batch<SceneFileRow>([
        db.prepare(`UPDATE generation_scene_files SET phase='unknown',updated_at=? WHERE generation_id=?
          AND file_plan_id=? AND auth_identity=? AND claim_token=? AND phase='registering' RETURNING *`).bind(c.now, ...identity),
        db.prepare(`SELECT * FROM generation_scene_files WHERE generation_id=? AND file_plan_id=? AND auth_identity=? AND claim_token=?`).bind(...identity),
      ])
      return { kind: written.results.length ? 'marked' : selected.results[0]?.phase === 'unknown' ? 'existing' : 'not_matched' }
    },
    /** 预读仅为解析冻结配置；最终UPDATE重新比较父收据及原文，不以旧读授权。 */
    async claim(c) {
      assertSceneFileClaim(c)
      const row = await db.prepare(`SELECT f.*,s.continuation_body AS frozen_continuation FROM generation_scene_files f
        JOIN generation_submissions s ON s.generation_id=f.generation_id AND s.stage='scene'
        WHERE f.generation_id=?`).bind(c.generation_id).first<SceneFileRow & { frozen_continuation: string | null }>()
      if (!row || row.file_plan_id !== c.file_plan_id || row.auth_identity !== c.auth_identity
        || row.phase !== 'prepared' || row.retired_at !== null || row.frozen_continuation === null) return { kind: 'ineligible' }
      const duration = assertSceneFilePlan({ ...row, expected_continuation_body: row.frozen_continuation, now: c.now })
      const [updated] = await db.batch<SceneFileRow>([
        db.prepare(`UPDATE generation_scene_files SET phase='registering',claim_token=?,updated_at=?
          WHERE generation_id=? AND file_plan_id=? AND phase='prepared' AND retired_at IS NULL
          AND auth_identity=? AND scene_plan_id=? AND scene_request_id=? AND EXISTS (${eligible}) RETURNING *`)
          .bind(c.claim_token, c.now, c.generation_id, c.file_plan_id, c.auth_identity, row.scene_plan_id, row.scene_request_id,
            c.generation_id, row.user_id, row.scene_plan_id, row.scene_request_id, c.auth_identity, row.frozen_continuation, duration),
      ])
      return updated.results.length ? { kind: 'claimed', row: updated.results[0] } : { kind: 'ineligible' }
    },
    async prepare(c) {
      const duration = assertSceneFilePlan(c)
      const identity = [c.generation_id, c.user_id, c.scene_plan_id, c.scene_request_id, c.auth_identity, c.expected_continuation_body, duration]
      const values = sceneFilePlanFields.map(field => c[field])
      const [inserted, live, existing] = await db.batch<SceneFileRow>([
        db.prepare(`INSERT INTO generation_scene_files(${sceneFilePlanFields.join(',')},created_at,updated_at)
          SELECT ${values.map(() => '?').join(',')},?,? WHERE EXISTS (${eligible})
          AND NOT EXISTS (SELECT 1 FROM generation_scene_files WHERE generation_id=? OR file_plan_id=?) RETURNING *`)
          .bind(...values, c.now, c.now, ...identity, c.generation_id, c.file_plan_id),
        db.prepare(eligible).bind(...identity),
        db.prepare('SELECT * FROM generation_scene_files WHERE generation_id=? OR file_plan_id=?')
          .bind(c.generation_id, c.file_plan_id),
      ])
      if (!live.results.length || existing.results.some(row => row.retired_at !== null)) return { kind: 'ineligible' }
      if (!existing.results.length) throw new Error('Prepared scene file is missing')
      if (existing.results.length !== 1) throw new SceneFilePlanConflict()
      assertSameSceneFilePlan(existing.results[0], c)
      return { kind: inserted.results.length ? 'prepared' : 'existing', row: existing.results[0] }
    },
  }
}
