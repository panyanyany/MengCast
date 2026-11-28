import type { PoolClient } from 'pg'
import type { GenerationSubmissionRow, InitialSubmissionStartStore } from '../../generations/submission-store'
import type { GenerationRow } from '../../types'
import type { RuntimeDatabase } from './contracts'
import { withPostgresTransaction } from './postgres-transactions'

/** 无锁定位仅决定锁入口；锁后核owner/upload身份及完整资格，不能用旧快照授执行权。 */
export async function lockQueuedGeneration(db: RuntimeDatabase, generationId: string) {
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
    || generation.status !== 'queued' || generation.attempts !== 0 || generation.refunded !== 0
    || generation.removed_at !== null || generation.expired_at !== null || generation.provider_request_id !== null) return null
  return generation
}

/** 原生事务内唯一认领及任务启动；HTTP必须在提交后锁外执行。 */
export function createPostgresGenerationStartStore(pool: { connect(): Promise<PoolClient> }): InitialSubmissionStartStore {
  return { startPrepared(command) {
    if (!['single', 'scene'].includes(command.stage)) throw new Error('Invalid initial submission stage')
    return withPostgresTransaction(pool, async db => {
      const generation = await lockQueuedGeneration(db, command.generation_id)
      if (!generation) return { kind: 'ineligible' as const }
      const row = await db.first<GenerationSubmissionRow>(`SELECT * FROM generation_submissions
        WHERE generation_id=$1 AND stage=$2 FOR UPDATE`, [command.generation_id, command.stage])
      if (!row || row.plan_id !== command.plan_id || row.user_id !== generation.user_id || row.provider !== generation.provider
        || row.retired_at !== null || row.phase !== 'prepared') return { kind: 'ineligible' as const }
      const claimed = await db.first<GenerationSubmissionRow>(`UPDATE generation_submissions
        SET phase='inflight',claim_token=$1,updated_at=$2 WHERE generation_id=$3 AND stage=$4
        AND plan_id=$5 AND phase='prepared' AND retired_at IS NULL RETURNING *`,
      [command.claim_token, command.now, command.generation_id, command.stage, command.plan_id])
      if (!claimed) throw new Error('Generation start claim invariant failed')
      const updated = await db.first<{ id: string }>(`UPDATE generations SET status='processing',attempts=1,updated_at=$1
        WHERE id=$2 AND status='queued' AND attempts=0 AND refunded=0 AND removed_at IS NULL
        AND expired_at IS NULL AND provider_request_id IS NULL RETURNING id`, [command.now, command.generation_id])
      if (!updated) throw new Error('Generation start state invariant failed')
      return { kind: 'started' as const, row: claimed }
    })
  } }
}
