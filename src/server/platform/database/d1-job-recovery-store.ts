import type { JobRecoveryStore } from '../../job-recovery'
import type { GenerationRow } from '../../types'
import { createD1GenerationSubmissionStore } from './d1-generation-submission-store'

/** 恢复只读取候选及原提交事实，不在扫描阶段改动任务或账务。 */
export function createD1JobRecoveryStore(db: D1Database): JobRecoveryStore {
  return {
    async scanStale(before) {
      const rows = await db.prepare(`SELECT * FROM generations WHERE status IN ('queued','processing')
        AND removed_at IS NULL AND expired_at IS NULL AND updated_at < ? ORDER BY updated_at LIMIT 50`).bind(before).all<GenerationRow>()
      return rows.results
    },
    readInitial: createD1GenerationSubmissionStore(db).readInitial,
  }
}
