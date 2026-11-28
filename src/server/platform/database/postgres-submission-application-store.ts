import type { PoolClient } from 'pg'
import { assertApplicationCommand, type InitialSubmissionApplicationStore } from '../../generations/submission-application-store'
import type { GenerationSubmissionRow } from '../../generations/submission-store'
import type { GenerationRow } from '../../types'
import { withPostgresTransaction } from './postgres-transactions'

/** owner→upload→generation→submission锁后复核，晚响应不能复活来源或覆盖已推进阶段。 */
export function createPostgresSubmissionApplicationStore(pool: { connect(): Promise<PoolClient> }): InitialSubmissionApplicationStore {
  return { async applyAccepted(command) {
    assertApplicationCommand(command)
    return withPostgresTransaction(pool, async db => {
      const located = await db.first<{ user_id: string; upload_id: string }>('SELECT user_id,upload_id FROM generations WHERE id=$1', [command.generationId])
      if (!located) return { kind: 'not_matched' as const }
      const owner = await db.first<{ status: string }>('SELECT status FROM users WHERE id=$1 FOR UPDATE', [located.user_id])
      const upload = await db.first<{ user_id: string; write_state: string; expired_at: string | null }>(
        'SELECT user_id,write_state,expired_at FROM uploads WHERE id=$1 FOR UPDATE', [located.upload_id])
      const generation = await db.first<GenerationRow>('SELECT * FROM generations WHERE id=$1 FOR UPDATE', [command.generationId])
      const row = await db.first<GenerationSubmissionRow>(`SELECT * FROM generation_submissions
        WHERE generation_id=$1 AND stage=$2 AND plan_id=$3 AND claim_token=$4 FOR UPDATE`,
      [command.generationId, command.stage, command.planId, command.claimToken])
      if (!owner || owner.status !== 'active' || !upload || upload.user_id !== located.user_id
        || upload.write_state !== 'ready' || upload.expired_at !== null || !generation
        || generation.user_id !== located.user_id || generation.upload_id !== located.upload_id
        || generation.status !== 'processing' || generation.attempts !== 1 || generation.refunded !== 0
        || generation.removed_at !== null || generation.expired_at !== null || !row
        || row.user_id !== generation.user_id || row.provider !== generation.provider
        || row.phase !== 'accepted' || row.retired_at !== null || row.request_id === null || row.result_meta === null || row.accepted_at === null) {
        return { kind: 'not_matched' as const }
      }
      if (generation.provider_request_id !== null) {
        return { kind: generation.provider_request_id === row.request_id && generation.provider_meta === row.result_meta
          && generation.started_at === row.accepted_at ? 'existing' as const : 'not_matched' as const }
      }
      if (generation.started_at !== null && generation.started_at !== row.accepted_at) return { kind: 'not_matched' as const }
      const written = await db.first<{ id: string }>(`UPDATE generations SET provider_request_id=$1,provider_meta=$2,started_at=$3,updated_at=$4
        WHERE id=$5 AND provider_request_id IS NULL RETURNING id`, [row.request_id, row.result_meta, row.accepted_at, command.now, command.generationId])
      if (!written) throw new Error('Submission application state invariant failed')
      return { kind: 'applied' as const }
    })
  } }
}
