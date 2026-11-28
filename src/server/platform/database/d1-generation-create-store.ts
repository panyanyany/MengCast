import { ledgerStatements } from '../../credits'
import type { GenerationCreateStore } from '../../generations/creation-store'
import { dailyCapGuard, generationEligibilityGuards } from './generation-guards'
import type { GenerationRow } from '../../types'
import { ApiError } from '../../util'
import { isCheckViolation } from './errors'

/** 插入后检查完整准入资格，再扣费；所有写入和结果读取属于同一原生批次。 */
export function createD1GenerationCreateStore(db: D1Database): GenerationCreateStore {
  return { async create(c) {
    try {
      const results = await db.batch<GenerationRow>([
        db.prepare(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,
          upload_id,status,provider,provider_meta,created_at,updated_at,consent_at,consent_text) VALUES (?,?,?,?,?,?,?,'queued',?,?,?,?,?,?)`)
          .bind(c.id, c.userId, c.templateId, c.durationId, c.durationSeconds, c.creditsCost,
            c.uploadId, c.provider, c.providerMeta, c.now, c.now, c.consentText ? c.now : null, c.consentText ?? null),
        ...generationEligibilityGuards(db, c.userId, c.uploadId),
        ...dailyCapGuard(db, c.dailyCap, c.now),
        ...ledgerStatements(db, { userId: c.userId, delta: -c.creditsCost, reason: 'generation',
          refId: c.id, idempotencyKey: `generation:${c.id}` }, c.now),
        db.prepare('SELECT * FROM generations WHERE id=?').bind(c.id),
      ])
      const row = results.at(-1)?.results[0]
      if (!row) throw new Error('Created generation row is missing')
      return row
    } catch (error) {
      // 不通过重读计数猜测失败原因，也不将未知 CHECK、唯一约束或外键当作业务冲突。
      const failures = [
        ['generation_account_active_guard', 403, 'account_disabled'],
        ['generation_upload_eligible_guard', 400, 'invalid_upload'],
        ['generation_active_cap_guard', 429, 'too_many_active_jobs'],
        ['generation_daily_cap_guard', 429, 'daily_limit'],
        ['credit_allocation_guard', 402, 'insufficient_credits'],
      ] as const
      for (const [constraint, status, code] of failures) {
        if (isCheckViolation(error, constraint)) throw new ApiError(status, code)
      }
      throw error
    }
  } }
}
