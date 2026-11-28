import type { PoolClient } from 'pg'
import { assertSameInitialPlan, initialSubmissionFields, PlanConflict,
  type GenerationSubmissionRow, type InitialSubmissionStore } from '../../generations/submission-store'
import type { GenerationRow } from '../../types'
import type { RuntimeDatabase } from './contracts'
import { withPostgresTransaction } from './postgres-transactions'

/** 无锁定位仅决定锁入口；锁后核owner/upload身份及完整资格，不能用旧快照授执行权。 */
async function lockLive(db: RuntimeDatabase, generationId: string) {
  const located = await db.first<{ user_id: string; upload_id: string }>(
    'SELECT user_id,upload_id FROM generations WHERE id=$1', [generationId])
  if (!located) return null
  const owner = await db.first<{ status: string }>('SELECT status FROM users WHERE id=$1 FOR UPDATE', [located.user_id])
  const upload = await db.first<{ user_id: string; write_state: string; expired_at: string | null }>(
    'SELECT user_id,write_state,expired_at FROM uploads WHERE id=$1 FOR UPDATE', [located.upload_id])
  const generation = await db.first<GenerationRow>('SELECT * FROM generations WHERE id=$1 FOR UPDATE', [generationId])
  if (!owner || owner.status !== 'active' || !upload || upload.user_id !== located.user_id
    || upload.write_state !== 'ready' || upload.expired_at !== null || !generation
    || generation.user_id !== located.user_id || generation.upload_id !== located.upload_id
    || !['queued', 'processing'].includes(generation.status) || generation.refunded !== 0
    || generation.removed_at !== null || generation.expired_at !== null || generation.provider_request_id !== null) return null
  return generation
}

/** single/scene初始计划原生事务：账户→上传→生成→计划，不改任务start状态或跨HTTP持锁。 */
export function createPostgresGenerationSubmissionStore(pool: { connect(): Promise<PoolClient> }): InitialSubmissionStore {
  return {
    /** 单次原生快照读取；成熟事务helper保证原错误及连接释放，不持业务行锁。 */
    readInitial(generationId) {
      return withPostgresTransaction(pool, db => db.first<GenerationSubmissionRow>(`SELECT * FROM generation_submissions
        WHERE generation_id=$1 AND stage IN ('single','scene')`, [generationId]))
    },
    async prepare(plan) {
      if (!['single', 'scene'].includes(plan.stage)) throw new Error('Invalid initial submission stage')
      try {
        return await withPostgresTransaction(pool, async db => {
          const generation = await lockLive(db, plan.generation_id)
          if (!generation || generation.user_id !== plan.user_id || generation.provider !== plan.provider) return { kind: 'ineligible' as const }
          const existing = await db.query<GenerationSubmissionRow>(`SELECT * FROM generation_submissions
            WHERE (generation_id=$1 AND stage IN ('single','scene')) OR plan_id=$2
            ORDER BY generation_id,stage FOR UPDATE`, [plan.generation_id, plan.plan_id])
          if (existing.some(row => row.retired_at !== null)) return { kind: 'ineligible' as const }
          if (existing.length) {
            if (existing.length !== 1) throw new PlanConflict()
            assertSameInitialPlan(existing[0], plan)
            return { kind: 'existing' as const, row: existing[0] }
          }
          // 旧processing或曾尝试的queued无持久事实，可能已付费，禁止首次冻结后盲重提。
          if (generation.status !== 'queued' || generation.attempts !== 0) return { kind: 'ineligible' as const }
          const values = initialSubmissionFields.map(field => plan[field])
          const row = await db.first<GenerationSubmissionRow>(`INSERT INTO generation_submissions(
            ${initialSubmissionFields.join(',')},created_at,updated_at)
            VALUES (${values.map((_, i) => `$${i + 1}`).join(',')},$12,$12) RETURNING *`, [...values, plan.now])
          if (!row) throw new Error('Prepared generation submission is missing')
          return { kind: 'prepared' as const, row }
        })
      } catch (error) {
        // 仅全局plan_id同时抢占的精确原生唯一冲突属于不可变身份冲突，其它原Error透传。
        if (error && typeof error === 'object' && Reflect.get(error, 'code') === '23505'
          && Reflect.get(error, 'table') === 'generation_submissions'
          && Reflect.get(error, 'constraint') === 'generation_submissions_plan_id_key') throw new PlanConflict()
        throw error
      }
    },
    claim(command) {
      if (!['single', 'scene'].includes(command.stage)) throw new Error('Invalid initial submission stage')
      return withPostgresTransaction(pool, async db => {
        const generation = await lockLive(db, command.generation_id)
        if (!generation) return { kind: 'ineligible' as const }
        const row = await db.first<GenerationSubmissionRow>(`SELECT * FROM generation_submissions
          WHERE generation_id=$1 AND stage=$2 FOR UPDATE`, [command.generation_id, command.stage])
        if (!row || row.plan_id !== command.plan_id || row.user_id !== generation.user_id || row.provider !== generation.provider
          || row.retired_at !== null || row.phase !== 'prepared') return { kind: 'ineligible' as const }
        const claimed = await db.first<GenerationSubmissionRow>(`UPDATE generation_submissions
          SET phase='inflight',claim_token=$1,updated_at=$2 WHERE generation_id=$3 AND stage=$4
          AND plan_id=$5 AND phase='prepared' AND retired_at IS NULL RETURNING *`,
        [command.claim_token, command.now, command.generation_id, command.stage, command.plan_id])
        return claimed ? { kind: 'claimed' as const, row: claimed } : { kind: 'ineligible' as const }
      })
    },
  }
}
