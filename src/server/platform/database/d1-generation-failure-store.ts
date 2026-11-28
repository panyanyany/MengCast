import { generationRefundStatements } from '../../credits'
import { assertFailureRequest, assertGenerationRefundComplete, assertGenerationRefundHistory, generationRefundIdentityFromDebit,
  type GenerationFailureStore, type GenerationRefundHistoryStore, type GenerationRefundHistory, type GenerationRefundProof } from '../../generations/failure-store'
import type { GenerationRow } from '../../types'
import { isCheckViolation, isLedgerIdempotencyConflict } from './errors'

/** 原路退款依赖批内身份断言；竞争只能凭完整历史证明返回未重复退款。 */
export function createD1GenerationFailureStore(db: D1Database): GenerationFailureStore & GenerationRefundHistoryStore {
  /** 具体流水列由新旧证明共用，SQL只绑定稳定业务键。 */
  function ledgerStatement(key: string) {
    return db.prepare(`SELECT user_id AS userId,ref_id AS refId,reason,delta,idempotency_key AS idempotencyKey,created_at AS createdAt
      FROM credit_ledger WHERE idempotency_key=?`).bind(key)
  }
  /** 原分配LEFT JOIN保留错误归属；普通完成与缺行历史共用同一组查询。 */
  function historyStatements(id: string) {
    return [
      ledgerStatement(`generation_refund:${id}`),
      db.prepare(`SELECT a.ledger_key AS ledgerKey,a.grant_id AS grantId,a.amount,g.id AS existingGrantId,g.user_id AS grantUserId
        FROM credit_allocations a LEFT JOIN credit_grants g ON g.id=a.grant_id WHERE a.ledger_key=?`).bind(`generation:${id}`),
      db.prepare(`SELECT user_id AS userId,source,ref_id AS refId,amount,created_at AS createdAt,expires_at AS expiresAt
        FROM credit_grants WHERE source='generation_refund' AND ref_id=?`).bind(id),
    ]
  }
  /** 仅组装驱动真实行；不复制纯history规则，也不构造当前generation状态。 */
  function history([ledger, allocations, grants]: D1Result[]): GenerationRefundHistory {
    const entries = allocations.results as {
      ledgerKey: string; grantId: string; amount: number; existingGrantId: string | null; grantUserId: string | null
    }[]
    return {
      ledger: (ledger.results[0] ?? null) as GenerationRefundHistory['ledger'],
      allocations: entries.map(entry => ({ ledgerKey: entry.ledgerKey, grantId: entry.grantId, amount: entry.amount,
        grant: entry.existingGrantId === null ? null : { id: entry.existingGrantId, userId: entry.grantUserId! } })),
      fallbackGrants: grants.results as GenerationRefundHistory['fallbackGrants'],
    }
  }
  /** 现行状态和历史在同一次batch读取，保持原Complete门禁及错误行为。 */
  async function completed(id: string) {
    const [generation, ...rows] = await db.batch([
      db.prepare('SELECT id,user_id AS userId,status,refunded,credits_cost AS creditsCost FROM generations WHERE id=?').bind(id),
      ...historyStatements(id),
    ])
    const row = generation.results[0] as GenerationRefundProof['generation'] | undefined
    if (!row) throw new Error('Generation refund proof task is missing')
    assertGenerationRefundComplete({ generation: row, ...history(rows) })
  }
  return {
    async assertMissingRefund(c) {
      // 缺行、独立扣费与全部退款历史必须同一原生快照，任何查询失败原样传播。
      const [generation, debit, ...rows] = await db.batch([
        db.prepare('SELECT id FROM generations WHERE id=?').bind(c.generationId),
        ledgerStatement(`generation:${c.generationId}`),
        ...historyStatements(c.generationId),
      ])
      if (generation.results.length) throw new Error('Generation refund history requires a missing task')
      const identity = generationRefundIdentityFromDebit(c, (debit.results[0] ?? null) as GenerationRefundHistory['ledger'])
      assertGenerationRefundHistory(identity, history(rows))
    },
    async fail(c) {
      assertFailureRequest(c)
      const generation = await db.prepare('SELECT * FROM generations WHERE id=?').bind(c.generationId).first<GenerationRow>()
      if (!generation || (c.expectedRequestId !== undefined && generation.provider_request_id !== c.expectedRequestId)
        || generation.status === 'succeeded') return false
      if (generation.status === 'failed' && generation.refunded === 1) { await completed(c.generationId); return false }
      if (!['queued', 'processing'].includes(generation.status) || generation.refunded !== 0)
        throw new Error('Generation refund state mismatch')
      try {
        const results = await db.batch([
          // queued 与 processing 都允许；服务商抢占不改变退款身份，账户、费用与退款标记必须相同。
          db.prepare(`INSERT INTO generation_failure_guard(ok) SELECT EXISTS (
            SELECT 1 FROM generations WHERE id=? AND user_id=? AND credits_cost=? AND refunded=0
            AND status IN ('queued','processing') AND (? IS NULL OR provider_request_id=?) AND typeof(credits_cost)='integer' AND credits_cost BETWEEN 0 AND 9007199254740991)`)
            .bind(generation.id, generation.user_id, generation.credits_cost, c.expectedRequestId ?? null, c.expectedRequestId ?? null),
          db.prepare(`INSERT INTO generation_failure_guard(ok) SELECT
            NOT EXISTS (SELECT 1 FROM credit_allocations a LEFT JOIN credit_grants g ON g.id=a.grant_id
              WHERE a.ledger_key=? AND (g.id IS NULL OR g.user_id<>? OR typeof(a.amount)<>'integer'
                OR a.amount<=0 OR a.amount>9007199254740991))
            AND (NOT EXISTS (SELECT 1 FROM credit_allocations WHERE ledger_key=?)
              OR (SELECT SUM(amount) FROM credit_allocations WHERE ledger_key=?)=?)
            AND NOT EXISTS (SELECT 1 FROM credit_grants WHERE source='generation_refund' AND ref_id=?)`)
            .bind(`generation:${generation.id}`, generation.user_id, `generation:${generation.id}`,
              `generation:${generation.id}`, generation.credits_cost, generation.id),
          db.prepare('DELETE FROM generation_failure_guard'),
          db.prepare(`UPDATE generations SET status='failed',refunded=1,error_code=?,error_message=?,completed_at=?,updated_at=?
            WHERE id=? AND user_id=? AND credits_cost=? AND refunded=0 AND status IN ('queued','processing')`)
            .bind(c.code.slice(0, 100), c.message.slice(0, 1000), c.now, c.now, generation.id, generation.user_id, generation.credits_cost),
          ...generationRefundStatements(db, generation.id, c.code.slice(0, 100), c.now),
        ])
        return results[3].meta.changes > 0
      } catch (error) {
        if (c.expectedRequestId !== undefined && isCheckViolation(error, 'generation_failure_snapshot_guard')) {
          // 批已整体回滚；后读仅分类过期请求，绝不凭后读再授权退款。
          try {
            const current = await db.prepare('SELECT provider_request_id FROM generations WHERE id=?')
              .bind(c.generationId).first<{ provider_request_id: string | null }>()
            if (!current || current.provider_request_id !== c.expectedRequestId) return false
          } catch { /* 分类读取失败仍保留原提交异常。 */ }
        }
        if (isCheckViolation(error, 'generation_failure_snapshot_guard') || isLedgerIdempotencyConflict(error)) {
          try { await completed(generation.id); return false } catch { /* 诊断读取或证明失败不能替换原提交异常。 */ }
        }
        throw error
      }
    },
  }
}
