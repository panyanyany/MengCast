import type { PoolClient } from 'pg'
import { assertSceneFileTransfer, sceneFileReadyExpiry, SceneFileExpiryConflict, assertSceneFileReceipt, SceneFileReceiptConflict, assertSceneFileClaim, assertSceneFilePlan, assertSameSceneFilePlan, sceneFilePlanFields, SceneFilePlanConflict,
  type SceneFileClaimCommand, type SceneFileRow, type SceneFileStore } from '../../generations/scene-file-store'
import { withPostgresTransaction } from './postgres-transactions'
import type { RuntimeDatabase } from './contracts'

const eligible = `SELECT 1 FROM generations g JOIN users u ON u.id=g.user_id
  JOIN uploads p ON p.id=g.upload_id JOIN generation_submissions s ON s.generation_id=g.id AND s.stage='scene'
  WHERE g.id=$1 AND g.user_id=$2 AND g.upload_id=$3 AND s.plan_id=$4 AND s.request_id=$5
  AND s.auth_identity=$6 AND s.continuation_body=$7 AND g.duration_seconds=$8
  AND u.status='active' AND p.user_id=g.user_id AND p.write_state='ready' AND p.expired_at IS NULL
  AND g.provider='yir' AND g.status='processing' AND g.attempts=1 AND g.refunded=0 AND g.removed_at IS NULL AND g.expired_at IS NULL
  AND s.provider='yir' AND s.user_id=g.user_id AND s.phase='accepted' AND s.retired_at IS NULL
  AND s.request_id IS NOT NULL AND s.result_meta IS NOT NULL AND s.accepted_at IS NOT NULL
  AND g.provider_request_id=s.request_id AND g.provider_meta=s.result_meta AND g.started_at=s.accepted_at`

/** 同一父链固定锁序；无锁定位只决定入口，资格始终锁后重核。 */
async function lockParent(db: RuntimeDatabase, generationId: string) {
  const located = await db.first<{ user_id: string; upload_id: string }>('SELECT user_id,upload_id FROM generations WHERE id=$1', [generationId])
  if (!located) return null
  await db.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [located.user_id])
  await db.query('SELECT id FROM uploads WHERE id=$1 FOR UPDATE', [located.upload_id])
  await db.query('SELECT id FROM generations WHERE id=$1 FOR UPDATE', [generationId])
  await db.query("SELECT plan_id FROM generation_submissions WHERE generation_id=$1 AND stage='scene' FOR UPDATE", [generationId])
  return located
}

/** 共享claim与ready的完整父锁/配置资格，不能以旧Files读结果授执行权。 */
async function lockEligibleFile(db: RuntimeDatabase, c: SceneFileClaimCommand) {
  const located = await lockParent(db, c.generation_id)
  if (!located) return null
  const row = await db.first<SceneFileRow>(`SELECT * FROM generation_scene_files WHERE generation_id=$1 FOR UPDATE`, [c.generation_id])
  if (!row || row.user_id !== located.user_id || row.file_plan_id !== c.file_plan_id || row.auth_identity !== c.auth_identity
    || row.retired_at !== null) return null
  const scene = await db.first<{ continuation_body: string | null }>(
    "SELECT continuation_body FROM generation_submissions WHERE generation_id=$1 AND stage='scene'", [c.generation_id])
  if (!scene || scene.continuation_body === null) return null
  const duration = assertSceneFilePlan({ ...row, expected_continuation_body: scene.continuation_body, now: c.now })
  if (!await db.first(eligible, [c.generation_id, row.user_id, located.upload_id, row.scene_plan_id,
    row.scene_request_id, c.auth_identity, scene.continuation_body, duration])) return null
  return row
}

/** 收据/未知只锁账户→可选generation→Files，不反取已丢失的upload或scene。 */
async function lockFact(db: RuntimeDatabase, c: SceneFileClaimCommand) {
  const identity = [c.generation_id, c.file_plan_id, c.auth_identity, c.claim_token]
  const located = await db.first<{ user_id: string }>(`SELECT user_id FROM generation_scene_files
    WHERE generation_id=$1 AND file_plan_id=$2 AND auth_identity=$3 AND claim_token=$4`, identity)
  if (!located) return null
  await db.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [located.user_id])
  await db.query('SELECT id FROM generations WHERE id=$1 FOR UPDATE', [c.generation_id])
  const row = await db.first<SceneFileRow>(`SELECT * FROM generation_scene_files
    WHERE generation_id=$1 AND file_plan_id=$2 AND auth_identity=$3 AND claim_token=$4 FOR UPDATE`, identity)
  if (row && row.user_id !== located.user_id) throw new Error('Scene file ownership changed')
  return row
}

/** 原生锁序账户→上传→生成→scene→Files；锁外不得调用远端HTTP。 */
export function createPostgresSceneFileStore(pool: { connect(): Promise<PoolClient> }): SceneFileStore {
  return {
    read(id) { return withPostgresTransaction(pool, db => db.first<SceneFileRow>('SELECT * FROM generation_scene_files WHERE generation_id=$1', [id])) },
    /** 继承账户→上传→生成→scene→Files锁序；事务提交后才允许本次外发。 */
    async authorizeTransfer(c) {
      assertSceneFileTransfer(c)
      return withPostgresTransaction(pool, async db => {
        const row = await lockEligibleFile(db, c)
        if (!row || row.phase !== 'registered' || row.claim_token !== c.claim_token || row.file_id !== c.file_id
          || (row.remote_expires_at !== null && row.remote_expires_at <= c.now)) return { kind: 'ineligible' as const }
        return { kind: 'authorized' as const, row }
      })
    },
    /** 持久ready只接受当前真实父链和原file；相同证明重放不改首次时间。 */
    async recordReady(c) {
      const expiry = sceneFileReadyExpiry(c)
      return withPostgresTransaction(pool, async db => {
        const row = await lockEligibleFile(db, c)
        if (!row || row.claim_token !== c.claim_token || row.file_id !== c.file_id
          || !['registered','ready'].includes(row.phase)) return { kind: 'ineligible' as const }
        if (row.remote_expires_at !== null && row.remote_expires_at !== expiry) throw new SceneFileExpiryConflict()
        if (row.phase === 'ready') return { kind: 'existing' as const, row }
        const written = await db.first<SceneFileRow>(`UPDATE generation_scene_files SET phase='ready',remote_expires_at=$1,
          ready_checked_at=$2,updated_at=$2 WHERE generation_id=$3 AND file_plan_id=$4 AND auth_identity=$5
          AND claim_token=$6 AND file_id=$7 AND phase='registered' AND retired_at IS NULL RETURNING *`,
        [expiry, c.checked_at, c.generation_id, c.file_plan_id, c.auth_identity, c.claim_token, c.file_id])
        return written ? { kind: 'recorded' as const, row: written } : { kind: 'ineligible' as const }
      })
    },
    /** 事实入库不复活父任务，late invalid只补ID并保原phase。 */
    async recordReceipt(c) {
      assertSceneFileReceipt(c)
      return withPostgresTransaction(pool, async db => {
        const row = await lockFact(db, c)
        if (!row) return { kind: 'not_matched' as const }
        if (row.file_id !== null) {
          if (row.file_id !== c.file_id) throw new SceneFileReceiptConflict()
          return { kind: 'existing' as const }
        }
        if (!['registering', 'unknown', 'invalid'].includes(row.phase)) return { kind: 'not_matched' as const }
        const written = await db.first<SceneFileRow>(`UPDATE generation_scene_files SET file_id=$1,updated_at=$2,
          phase=CASE WHEN phase='invalid' THEN phase ELSE 'registered' END WHERE generation_id=$3
          AND file_plan_id=$4 AND auth_identity=$5 AND claim_token=$6 AND file_id IS NULL
          AND phase IN ('registering','unknown','invalid') RETURNING *`,
        [c.file_id, c.now, c.generation_id, c.file_plan_id, c.auth_identity, c.claim_token])
        return { kind: written ? 'recorded' as const : 'not_matched' as const }
      })
    },
    /** 只标记registering本次结果未知，不重授token、不覆盖receipt。 */
    async markUnknown(c) {
      assertSceneFileClaim(c)
      return withPostgresTransaction(pool, async db => {
        const row = await lockFact(db, c)
        if (!row) return { kind: 'not_matched' as const }
        if (row.phase === 'unknown') return { kind: 'existing' as const }
        if (row.phase !== 'registering') return { kind: 'not_matched' as const }
        const written = await db.first<SceneFileRow>(`UPDATE generation_scene_files SET phase='unknown',updated_at=$1
          WHERE generation_id=$2 AND file_plan_id=$3 AND auth_identity=$4 AND claim_token=$5 AND phase='registering' RETURNING *`,
        [c.now, c.generation_id, c.file_plan_id, c.auth_identity, c.claim_token])
        return { kind: written ? 'marked' as const : 'not_matched' as const }
      })
    },
    /** 只有本次prepared UPDATE命中才授权一次注册，不重放registering或相同token。 */
    async claim(c) {
      assertSceneFileClaim(c)
      return withPostgresTransaction(pool, async db => {
        const row = await lockEligibleFile(db, c)
        if (!row || row.phase !== 'prepared') return { kind: 'ineligible' as const }
        const claimed = await db.first<SceneFileRow>(`UPDATE generation_scene_files SET phase='registering',claim_token=$1,updated_at=$2
          WHERE generation_id=$3 AND file_plan_id=$4 AND auth_identity=$5 AND phase='prepared' AND retired_at IS NULL RETURNING *`,
        [c.claim_token, c.now, c.generation_id, c.file_plan_id, c.auth_identity])
        return claimed ? { kind: 'claimed' as const, row: claimed } : { kind: 'ineligible' as const }
      })
    },
    async prepare(c) {
      const duration = assertSceneFilePlan(c)
      try {
        return await withPostgresTransaction(pool, async db => {
          const located = await lockParent(db, c.generation_id)
          if (!located || located.user_id !== c.user_id) return { kind: 'ineligible' as const }
          const live = await db.first(eligible,
          [c.generation_id, c.user_id, located.upload_id, c.scene_plan_id, c.scene_request_id, c.auth_identity, c.expected_continuation_body, duration])
          if (!live) return { kind: 'ineligible' as const }
          const existing = await db.query<SceneFileRow>(`SELECT * FROM generation_scene_files
            WHERE generation_id=$1 OR file_plan_id=$2 ORDER BY generation_id FOR UPDATE`, [c.generation_id, c.file_plan_id])
          if (existing.some(row => row.retired_at !== null)) return { kind: 'ineligible' as const }
          if (existing.length) {
            if (existing.length !== 1) throw new SceneFilePlanConflict()
            assertSameSceneFilePlan(existing[0], c)
            return { kind: 'existing' as const, row: existing[0] }
          }
          const values = sceneFilePlanFields.map(field => c[field])
          const row = await db.first<SceneFileRow>(`INSERT INTO generation_scene_files(${sceneFilePlanFields.join(',')},created_at,updated_at)
            VALUES (${values.map((_, i) => `$${i + 1}`).join(',')},$13,$13) RETURNING *`, [...values, c.now])
          if (!row) throw new Error('Prepared scene file is missing')
          return { kind: 'prepared' as const, row }
        })
      } catch (error) {
        if (error && typeof error === 'object' && Reflect.get(error, 'code') === '23505'
          && Reflect.get(error, 'table') === 'generation_scene_files'
          && Reflect.get(error, 'constraint') === 'generation_scene_files_file_plan_id_key') throw new SceneFilePlanConflict()
        throw error
      }
    },
  }
}
