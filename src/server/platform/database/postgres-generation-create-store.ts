import type { PoolClient } from 'pg'
import type { GenerationCreateStore } from '../../generations/creation-store'
import type { GenerationRow } from '../../types'
import { ApiError } from '../../util'
import { utcDayStart } from '../../settings'
import { withPostgresTransaction } from './postgres-transactions'
import { applyPostgresLedger, InsufficientCreditsError } from './postgres-credits'

// 两整数 advisory 锁的首键限定生成准入命名空间，次键为 UTC 自然日。
const GENERATION_DAY_LOCK_NAMESPACE = 0x47454e43

/** 全站日锁 → 账户锁 → 上传锁；资格、额度、任务和扣费在同一连接事务内完成。 */
export function createPostgresGenerationCreateStore(pool: { connect(): Promise<PoolClient> }): GenerationCreateStore {
  return { async create(c) {
    try {
      return await withPostgresTransaction(pool, async (db) => {
        const day = utcDayStart(c.now)
        // 零上限也取得同一把日锁；不同配置的请求不能绕过有上限请求的全站串行规则。
        await db.query('SELECT pg_advisory_xact_lock($1,$2)', [GENERATION_DAY_LOCK_NAMESPACE, Math.floor(Date.parse(day) / 86400_000)])
        const account = await db.first<{ status: string }>('SELECT status FROM users WHERE id=$1 FOR UPDATE', [c.userId])
        if (!account || account.status !== 'active') throw new ApiError(403, 'account_disabled')
        const upload = await db.first<{ user_id: string; expired_at: string | null; write_state: string }>(
          'SELECT user_id,expired_at,write_state FROM uploads WHERE id=$1 FOR UPDATE', [c.uploadId])
        // 锁后复核激活状态；pending不能用旧预检结果进入任务和扣费事务。
        if (!upload || upload.user_id !== c.userId || upload.expired_at !== null || upload.write_state !== 'ready') {
          throw new ApiError(400, 'invalid_upload')
        }
        const active = await db.first<{ n: number }>("SELECT COUNT(*)::integer AS n FROM generations WHERE user_id=$1 AND status IN ('queued','processing')", [c.userId])
        if (active!.n >= 3) throw new ApiError(429, 'too_many_active_jobs')
        if (c.dailyCap > 0) {
          const total = await db.first<{ n: number }>('SELECT COUNT(*)::integer AS n FROM generations WHERE created_at >= $1', [day])
          if (total!.n >= c.dailyCap) throw new ApiError(429, 'daily_limit')
        }
        await db.execute(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,
          credits_cost,upload_id,status,provider,provider_meta,created_at,updated_at,consent_at,consent_text)
          VALUES ($1,$2,$3,$4,$5,$6,$7,'queued',$8,$9,$10,$10,$11,$12)`,
        [c.id, c.userId, c.templateId, c.durationId, c.durationSeconds, c.creditsCost,
          c.uploadId, c.provider, c.providerMeta, c.now, c.consentText ? c.now : null, c.consentText ?? null])
        await applyPostgresLedger(db, {
          userId: c.userId,
          delta: -c.creditsCost,
          reason: 'generation',
          refId: c.id,
          idempotencyKey: `generation:${c.id}`,
        }, c.now)
        const row = await db.first<GenerationRow>('SELECT * FROM generations WHERE id=$1', [c.id])
        if (!row) throw new Error('Created generation row is missing')
        return row
      })
    } catch (error) {
      if (error instanceof InsufficientCreditsError) throw new ApiError(402, 'insufficient_credits')
      throw error
    }
  } }
}
