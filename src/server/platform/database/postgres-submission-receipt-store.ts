import type { PoolClient } from 'pg'
import { ReceiptConflict, type GenerationSubmissionRow, type InitialSubmissionReceiptStore, type InitialSubmissionReceipt, type VideoSubmissionReceipt, type VideoSubmissionReceiptStore, type GenerationSubmissionStage } from '../../generations/submission-store'
import { withPostgresTransaction } from './postgres-transactions'

type ReceiptFacts = { recordReceipt(command: InitialSubmissionReceipt | VideoSubmissionReceipt): ReturnType<InitialSubmissionReceiptStore['recordReceipt']> }
/** 只持久化远端事实，按账户→可选生成→计划锁序与注销串行，不授live写回权限。 */
function createReceiptFacts(pool: { connect(): Promise<PoolClient> }, stages: readonly GenerationSubmissionStage[]): ReceiptFacts {
  return { async recordReceipt(command) {
    if (!stages.includes(command.stage) || typeof command.resultMeta !== 'string'
      || [command.generationId, command.planId, command.claimToken, command.requestId].some(value => typeof value !== 'string' || !value.length)) {
      throw new Error('Invalid initial submission receipt')
    }
    return withPostgresTransaction(pool, async db => {
      const identity = [command.generationId, command.stage, command.planId, command.claimToken]
      // 无锁定位只决定账户入口；锁后精确重核身份，缺少来源也不创建任何业务行。
      const located = await db.first<{ user_id: string }>(`SELECT user_id FROM generation_submissions
        WHERE generation_id=$1 AND stage=$2 AND plan_id=$3 AND claim_token=$4`, identity)
      if (!located) return { kind: 'not_matched' as const }
      await db.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [located.user_id])
      await db.query('SELECT id FROM generations WHERE id=$1 FOR UPDATE', [command.generationId])
      const row = await db.first<GenerationSubmissionRow>(`SELECT * FROM generation_submissions
        WHERE generation_id=$1 AND stage=$2 AND plan_id=$3 AND claim_token=$4 FOR UPDATE`, identity)
      if (!row) return { kind: 'not_matched' as const }
      if (row.user_id !== located.user_id) throw new Error('Submission receipt ownership changed')
      if (row.phase === 'accepted') {
        if (row.request_id !== command.requestId || (row.retired_at === null && row.result_meta !== command.resultMeta)) throw new ReceiptConflict()
        return { kind: 'existing' as const }
      }
      if (!['inflight', 'unknown'].includes(row.phase)) return { kind: 'not_matched' as const }
      // 仅已退休行强制最小事实；原子注销已清正文，不得由晚响应重新填入敏感metadata。
      const written = await db.first<GenerationSubmissionRow>(`UPDATE generation_submissions SET phase='accepted',
        request_id=$1,result_meta=CASE WHEN retired_at IS NULL THEN $2 ELSE NULL END,accepted_at=$3,updated_at=$3
        WHERE generation_id=$4 AND stage=$5 AND plan_id=$6 AND claim_token=$7
          AND phase IN ('inflight','unknown') RETURNING *`, [command.requestId, command.resultMeta, command.now, ...identity])
      return { kind: written ? 'recorded' as const : 'not_matched' as const }
    })
  } }
}

/** 原初始入口仍拒video；仅共用receipt事实协议，不共用live写回资格。 */
export function createPostgresSubmissionReceiptStore(pool: { connect(): Promise<PoolClient> }): InitialSubmissionReceiptStore {
  return createReceiptFacts(pool, ['single','scene'])
}
/** video晚回执只保远端事实，退休CASE仍严格保持敏感NULL。 */
export function createPostgresVideoSubmissionReceiptStore(pool: { connect(): Promise<PoolClient> }): VideoSubmissionReceiptStore {
  return createReceiptFacts(pool, ['video'])
}
