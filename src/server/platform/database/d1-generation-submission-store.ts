import { assertSameInitialPlan, initialSubmissionFields, PlanConflict,
  type GenerationSubmissionRow, type InitialSubmissionStore } from '../../generations/submission-store'

// 与准入、注销一致的权威资格；D1所有检查和写入属于同一原生batch。
const live = `SELECT 1 FROM generations g JOIN users u ON u.id=g.user_id
  JOIN uploads p ON p.id=g.upload_id WHERE g.id=? AND u.status='active'
  AND p.user_id=g.user_id AND p.write_state='ready' AND p.expired_at IS NULL
  AND g.status IN ('queued','processing') AND g.refunded=0 AND g.removed_at IS NULL
  AND g.expired_at IS NULL AND g.provider_request_id IS NULL`

/** 只冻结初始single/scene请求与领取一次执行资格，不调用HTTP、不授收据写回权限。 */
export function createD1GenerationSubmissionStore(db: D1Database): InitialSubmissionStore {
  return {
    /** 不连接live来源、不解析或隐藏退休字段；无行才返回null。 */
    async readInitial(generationId) {
      return db.prepare(`SELECT * FROM generation_submissions
        WHERE generation_id=? AND stage IN ('single','scene')`).bind(generationId).first<GenerationSubmissionRow>()
    },
    async prepare(plan) {
      if (!['single', 'scene'].includes(plan.stage)) throw new Error('Invalid initial submission stage')
      const identity = [plan.generation_id, plan.user_id, plan.provider]
      const eligible = `${live} AND g.user_id=? AND g.provider=?`
      const values = initialSubmissionFields.map(field => plan[field])
      const rows = await db.batch<GenerationSubmissionRow>([
        db.prepare(`INSERT INTO generation_submissions(${initialSubmissionFields.join(',')},created_at,updated_at)
          SELECT ${values.map(() => '?').join(',')},?,? WHERE EXISTS (${eligible} AND g.status='queued' AND g.attempts=0)
          AND NOT EXISTS (SELECT 1 FROM generation_submissions WHERE
            (generation_id=? AND stage IN ('single','scene')) OR plan_id=?) RETURNING *`)
          .bind(...values, plan.now, plan.now, ...identity, plan.generation_id, plan.plan_id),
        db.prepare(eligible).bind(...identity),
        db.prepare(`SELECT * FROM generation_submissions WHERE
          (generation_id=? AND stage IN ('single','scene')) OR plan_id=?`).bind(plan.generation_id, plan.plan_id),
      ])
      // 失效来源及退休记录不被新调用复活，也不提供历史读取作为执行资格。
      if (!rows[1].results.length) return { kind: 'ineligible' }
      const existing = rows[2].results
      if (existing.some(row => row.retired_at !== null)) return { kind: 'ineligible' }
      if (!existing.length) return { kind: 'ineligible' }
      if (existing.length !== 1) throw new PlanConflict()
      assertSameInitialPlan(existing[0], plan)
      return { kind: rows[0].results.length ? 'prepared' : 'existing', row: existing[0] }
    },
    async claim(command) {
      if (!['single', 'scene'].includes(command.stage)) throw new Error('Invalid initial submission stage')
      const [result] = await db.batch<GenerationSubmissionRow>([
        db.prepare(`UPDATE generation_submissions SET phase='inflight',claim_token=?,updated_at=?
          WHERE generation_id=? AND stage=? AND plan_id=? AND phase='prepared' AND retired_at IS NULL
          AND EXISTS (${live} AND g.user_id=generation_submissions.user_id
            AND g.provider=generation_submissions.provider) RETURNING *`)
          .bind(command.claim_token, command.now, command.generation_id, command.stage,
            command.plan_id, command.generation_id),
      ])
      return result.results.length ? { kind: 'claimed', row: result.results[0] } : { kind: 'ineligible' }
    },
  }
}
