import type { GenerationSubmissionRow, InitialSubmissionUnknownStore, InitialSubmissionClaim, VideoSubmissionClaim, VideoSubmissionUnknownStore, GenerationSubmissionStage } from '../../generations/submission-store'

type UnknownFacts = { markUnknown(command: InitialSubmissionClaim | VideoSubmissionClaim): ReturnType<InitialSubmissionUnknownStore['markUnknown']> }
/** 精确CAS只标不确定事实，保原token与敏感清理，不授重新付费资格。 */
function createUnknownFacts(db: D1Database, stages: readonly GenerationSubmissionStage[]): UnknownFacts {
  return { async markUnknown(command) {
    if (!stages.includes(command.stage)) throw new Error('Invalid initial submission stage')
    const identity = [command.generation_id, command.stage, command.plan_id, command.claim_token]
    const [written, selected] = await db.batch<GenerationSubmissionRow>([
      db.prepare(`UPDATE generation_submissions SET phase='unknown',updated_at=?
        WHERE generation_id=? AND stage=? AND plan_id=? AND claim_token=? AND phase='inflight' RETURNING *`)
        .bind(command.now, ...identity),
      db.prepare(`SELECT * FROM generation_submissions WHERE generation_id=? AND stage=? AND plan_id=? AND claim_token=?`)
        .bind(...identity),
    ])
    if (written.results.length) return { kind: 'marked' }
    return { kind: selected.results[0]?.phase === 'unknown' ? 'existing' : 'not_matched' }
  } }
}

/** 初始入口继续严格拒video；有限stage仅共用成熟事实CAS，不授HTTP资格。 */
export function createD1SubmissionUnknownStore(db: D1Database): InitialSubmissionUnknownStore {
  return createUnknownFacts(db, ['single','scene'])
}
/** video专用事实入口；不查来源完整资格，注销后仍保最小责任。 */
export function createD1VideoSubmissionUnknownStore(db: D1Database): VideoSubmissionUnknownStore {
  return createUnknownFacts(db, ['video'])
}
