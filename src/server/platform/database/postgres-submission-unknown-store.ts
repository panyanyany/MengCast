import type { PoolClient } from 'pg'
import type { GenerationSubmissionRow, InitialSubmissionUnknownStore, InitialSubmissionClaim, VideoSubmissionClaim, VideoSubmissionUnknownStore, GenerationSubmissionStage } from '../../generations/submission-store'
import { withPostgresTransaction } from './postgres-transactions'

type UnknownFacts = { markUnknown(command: InitialSubmissionClaim | VideoSubmissionClaim): ReturnType<InitialSubmissionUnknownStore['markUnknown']> }
/** 账户→可选生成→计划与注销同序；晚错误不能降低已accepted收据。 */
function createUnknownFacts(pool: { connect(): Promise<PoolClient> }, stages: readonly GenerationSubmissionStage[]): UnknownFacts {
  return { async markUnknown(command) {
    if (!stages.includes(command.stage)) throw new Error('Invalid initial submission stage')
    return withPostgresTransaction(pool, async db => {
      const identity = [command.generation_id, command.stage, command.plan_id, command.claim_token]
      const located = await db.first<{ user_id: string }>(`SELECT user_id FROM generation_submissions
        WHERE generation_id=$1 AND stage=$2 AND plan_id=$3 AND claim_token=$4`, identity)
      if (!located) return { kind: 'not_matched' as const }
      await db.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [located.user_id])
      await db.query('SELECT id FROM generations WHERE id=$1 FOR UPDATE', [command.generation_id])
      const row = await db.first<GenerationSubmissionRow>(`SELECT * FROM generation_submissions
        WHERE generation_id=$1 AND stage=$2 AND plan_id=$3 AND claim_token=$4 FOR UPDATE`, identity)
      if (!row) return { kind: 'not_matched' as const }
      if (row.user_id !== located.user_id) throw new Error('Submission unknown ownership changed')
      if (row.phase === 'unknown') return { kind: 'existing' as const }
      if (row.phase !== 'inflight') return { kind: 'not_matched' as const }
      const written = await db.first<GenerationSubmissionRow>(`UPDATE generation_submissions SET phase='unknown',updated_at=$1
        WHERE generation_id=$2 AND stage=$3 AND plan_id=$4 AND claim_token=$5 AND phase='inflight' RETURNING *`,
      [command.now, ...identity])
      return { kind: written ? 'marked' as const : 'not_matched' as const }
    })
  } }
}

/** 初始入口继续严格拒video；有限stage仅共用成熟事实CAS，不授HTTP资格。 */
export function createPostgresSubmissionUnknownStore(pool: { connect(): Promise<PoolClient> }): InitialSubmissionUnknownStore {
  return createUnknownFacts(pool, ['single','scene'])
}
/** video专用事实入口；不查来源完整资格，注销后仍保最小责任。 */
export function createPostgresVideoSubmissionUnknownStore(pool: { connect(): Promise<PoolClient> }): VideoSubmissionUnknownStore {
  return createUnknownFacts(pool, ['video'])
}
