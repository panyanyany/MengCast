import { ReceiptConflict, type GenerationSubmissionRow, type InitialSubmissionReceiptStore, type InitialSubmissionReceipt, type VideoSubmissionReceipt, type VideoSubmissionReceiptStore, type GenerationSubmissionStage } from '../../generations/submission-store'

type ReceiptFacts = { recordReceipt(command: InitialSubmissionReceipt | VideoSubmissionReceipt): ReturnType<InitialSubmissionReceiptStore['recordReceipt']> }
/** 收据只记录远端事实；退休行只留最小责任，不创建或更新live任务。 */
function createReceiptFacts(db: D1Database, stages: readonly GenerationSubmissionStage[]): ReceiptFacts {
  return { async recordReceipt(command) {
    if (!stages.includes(command.stage) || typeof command.resultMeta !== 'string'
      || [command.generationId, command.planId, command.claimToken, command.requestId].some(value => typeof value !== 'string' || !value.length)) {
      throw new Error('Invalid initial submission receipt')
    }
    const identity = [command.generationId, command.stage, command.planId, command.claimToken]
    // CASE读取当前退休状态，不能用批次外旧快照重填已清除的敏感metadata。
    const [written, selected] = await db.batch<GenerationSubmissionRow>([
      db.prepare(`UPDATE generation_submissions SET phase='accepted',request_id=?,
        result_meta=CASE WHEN retired_at IS NULL THEN ? ELSE NULL END,accepted_at=?,updated_at=?
        WHERE generation_id=? AND stage=? AND plan_id=? AND claim_token=?
          AND phase IN ('inflight','unknown') RETURNING *`)
        .bind(command.requestId, command.resultMeta, command.now, command.now, ...identity),
      db.prepare(`SELECT * FROM generation_submissions WHERE generation_id=? AND stage=? AND plan_id=? AND claim_token=?`)
        .bind(...identity),
    ])
    if (written.results.length) return { kind: 'recorded' }
    const row = selected.results[0]
    if (!row || row.phase !== 'accepted') return { kind: 'not_matched' }
    if (row.request_id !== command.requestId || (row.retired_at === null && row.result_meta !== command.resultMeta)) throw new ReceiptConflict()
    return { kind: 'existing' }
  } }
}

/** 原初始入口仍拒video；仅共用receipt事实协议，不共用live写回资格。 */
export function createD1SubmissionReceiptStore(db: D1Database): InitialSubmissionReceiptStore {
  return createReceiptFacts(db, ['single','scene'])
}
/** video晚回执只保远端事实，退休CASE仍严格保持敏感NULL。 */
export function createD1VideoSubmissionReceiptStore(db: D1Database): VideoSubmissionReceiptStore {
  return createReceiptFacts(db, ['video'])
}
