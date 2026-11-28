import { assertCompletionRequest, type GenerationCompletionStore } from '../../generations/completion-store'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'
import type { RuntimeDatabase } from './contracts'

/** 固定业务SQL使用原生参数，完成资格在单UPDATE中复核，未知错误不捕获。 */
function completionStore(db: RuntimeDatabase, marker: '?' | '$'): GenerationCompletionStore {
  const p = (index: number) => marker === '?' ? '?' : `$${index}`
  return {
    async complete(c) {
      assertCompletionRequest(c)
      const result = await db.execute(`UPDATE generations SET status='succeeded',output_r2_key=${p(1)},
        provider_cost_cents=${p(2)},completed_at=${p(3)},updated_at=${p(4)}
        WHERE id=${p(5)} AND user_id=${p(6)} AND status='processing'
        AND removed_at IS NULL AND expired_at IS NULL${c.expectedRequestId === undefined ? '' : ` AND provider_request_id=${p(7)}`}`,
      [c.outputKey,c.costCents,c.now,c.now,c.generationId,c.userId,
        ...(c.expectedRequestId === undefined ? [] : [c.expectedRequestId])])
      return result.changes > 0
    },
    async hasValidOutput(c) {
      assertCompletionRequest(c)
      // 同key合法赢家拥有对象，旧请求条件不授予删除该赢家输出的权利。
      const row = await db.first(`SELECT 1 FROM generations WHERE id=${p(1)} AND user_id=${p(2)}
        AND status='succeeded' AND removed_at IS NULL AND expired_at IS NULL AND output_r2_key=${p(3)}`,
      [c.generationId,c.userId,c.outputKey])
      return row !== null
    },
    async recordCostIfMissing(c) {
      assertCompletionRequest(c)
      await db.execute(`UPDATE generations SET provider_cost_cents=${p(1)}
        WHERE id=${p(2)} AND user_id=${p(3)} AND provider_cost_cents IS NULL${c.expectedRequestId === undefined ? '' : ` AND provider_request_id=${p(4)}`}`,
      [c.costCents,c.generationId,c.userId,...(c.expectedRequestId === undefined ? [] : [c.expectedRequestId])])
    },
  }
}

/** Workers单条执行真实D1写入，不承担对象或通知副作用。 */
export function createD1GenerationCompletionStore(db: D1Database): GenerationCompletionStore {
  return completionStore(createD1Database(db),'?')
}

/** PG专用能力不依赖Env，连接和原始错误沿既有适配器规则。 */
export function createPostgresGenerationCompletionStore(db: PostgresConnection): GenerationCompletionStore {
  return completionStore(createPostgresDatabase(db),'$')
}
