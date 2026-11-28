import { alignSubscriptionGrantStatement, clawbackStatements, expireStatements, generationRefundStatements, ledgerStatements } from '../../credits'
import type { CreditTransactions, CreditTransactionStep } from './transactions'
import { creditTransactionAccounts } from './transactions'

/** D1 复用既有账务 SQL；业务写入和积分操作按调用顺序执行。 */
export function createD1CreditTransactions(db: D1Database): CreditTransactions {
  function statements(step: CreditTransactionStep): D1PreparedStatement[] {
    switch (step.kind) {
      case 'ledger': return ledgerStatements(db, step.entry)
      case 'clawback': return clawbackStatements(db, step.entry)
      case 'generationRefund': return generationRefundStatements(db, step.generationId, step.note, step.now)
      case 'expire': return expireStatements(db, step.now, step.userId)
      case 'alignSubscriptionGrant': return [alignSubscriptionGrantStatement(db, step, step.now)]
      case 'write': return [db.prepare(step.sql).bind(...(step.parameters ?? []).map((value) => typeof value === 'boolean' ? Number(value) : value))]
    }
  }
  return {
    async execute(transaction) {
      creditTransactionAccounts(transaction)
      // 任务和订阅的归属不变；先核对真实归属，不能相信调用方申报的账户。
      // PG 适配必须在账户锁定后的连接事务内进行同样复核。
      for (const step of transaction.steps) {
        if (step.kind !== 'generationRefund' && step.kind !== 'alignSubscriptionGrant') continue
        const table = step.kind === 'generationRefund' ? 'generations' : 'subscriptions'
        const id = step.kind === 'generationRefund' ? step.generationId : step.subscriptionId
        const owner = await db.prepare(`SELECT user_id FROM ${table} WHERE id = ?`).bind(id).first<{ user_id: string }>()
        if (owner?.user_id !== step.userId) throw new Error('Credit transaction account mismatch')
      }
      const batch: D1PreparedStatement[] = []
      const writeIndexes: number[] = []
      for (const step of transaction.steps) {
        if (step.kind === 'write') writeIndexes.push(batch.length)
        batch.push(...statements(step))
      }
      // D1 只能整批原子提交；不能对每个领域步骤分别提交。
      const result = batch.length ? await db.batch(batch) : []
      return { writes: writeIndexes.map((index) => ({ changes: result[index].meta.changes })) }
    },
  }
}
