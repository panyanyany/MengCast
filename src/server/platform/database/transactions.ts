import type { LedgerEntry } from '../../domain/ledger'
import type { DatabaseValue } from '../contracts'

export type ClawbackEntry = Omit<LedgerEntry, 'delta' | 'expiresAt'> & {
  maxAmount: number
  preferRefId?: string | null
  onlyPreferred?: boolean
}

/** 有序领域步骤；业务 SQL 必须适用于目标方言，适配器不猜测或改写 SQL。 */
export type CreditTransactionStep =
  | { kind: 'ledger'; entry: LedgerEntry }
  | { kind: 'clawback'; entry: ClawbackEntry }
  // 调用方须先在同一事务标记 failed/refunded=1；重复退款是幂等冲突并整体回滚。
  | { kind: 'generationRefund'; userId: string; generationId: string; note: string; now?: string }
  | { kind: 'expire'; userId: string; now: string }
  | { kind: 'alignSubscriptionGrant'; userId: string; subscriptionId: string; orderId: string; periodStart: string; periodEnd: string; expiresAt: string; now?: string }
  | { kind: 'write'; sql: string; parameters?: readonly DatabaseValue[] }

export interface CreditTransaction {
  // 必须包含所有受影响账户；PG 执行器先按固定顺序锁账户，再运行任何步骤。
  accountIds: readonly string[]
  steps: readonly CreditTransactionStep[]
}

export interface CreditTransactions {
  /** 全部步骤成功才提交；预期业务冲突由调用方精确分类，不在这里吞错。 */
  execute(transaction: CreditTransaction): Promise<{ writes: { changes: number }[] }>
}

/** 拒绝漏报账户；去重并固定排序，供 PG 在执行步骤前统一加锁。 */
export function creditTransactionAccounts(transaction: CreditTransaction): string[] {
  const accounts = [...new Set(transaction.accountIds)].sort()
  if (!accounts.length || accounts.some((id) => typeof id !== 'string' || !id.trim())) {
    throw new Error('Invalid credit transaction accounts')
  }
  for (const step of transaction.steps) {
    if (step.kind === 'write') continue
    const userId = step.kind === 'ledger' || step.kind === 'clawback' ? step.entry.userId : step.userId
    if (!accounts.includes(userId)) throw new Error('Invalid credit transaction accounts')
  }
  return accounts
}

/** 已完成步骤的稳定幂等冲突，不伪造任何数据库协议字段。 */
export class CreditIdempotencyConflictError extends Error {
  constructor(public readonly idempotencyKey: string) {
    super(`Credit idempotency conflict: ${idempotencyKey}`)
    this.name = 'CreditIdempotencyConflictError'
  }
}
